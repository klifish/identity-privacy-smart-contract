// SPDX-License-Identifier: MIT

pragma solidity >=0.7.0 <0.9.0;

import "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import "@account-abstraction/contracts/core/BaseAccount.sol";
import "@account-abstraction/contracts/core/Helpers.sol";
import "./MerkleRegistry.sol";
import "hardhat/console.sol";

interface IRegistry {
    function verify(
        uint[2] calldata _pA,
        uint[2][2] calldata _pB,
        uint[2] calldata _pC,
        uint[2] calldata _pubSignals
    ) external view returns (bool);
}

// The account shared by all registered users. A UserOperation runs if it comes with a
// registration (Merkle membership) proof made for its userOpHash: the proof shows that some
// registered user authorized exactly this operation, without revealing which one.
//
// Because every member can authorize operations and none can be told apart, the Runner limits
// what an operation may do:
//   R1 no ETH leaves the Runner through execute
//   R2 no calls to the EntryPoint (its deposit) or to the Runner itself
//   R3 the Runner never pays gas: an operation carries a paymaster or sets maxFeePerGas to 0
//   R4 calls only go to allowed contracts: fixed ones by address, per-user ones (e.g. UserData)
//      by code hash. Deployments stay possible: a new contract runs as itself, not as the Runner.
// R1-R3 are fixed; the owner (the RunnerFactory, i.e. its admin) maintains the R4 allowlist.
// Contracts called through the Runner must not authorize users by msg.sender, which is always
// the Runner, but by proofs (as UserData does).
contract Runner is BaseAccount, Initializable {
    using UserOperationLib for PackedUserOperation;

    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    IEntryPoint private immutable _entryPoint;
    IRegistry private immutable _registry;

    address private _owner;

    // UserOperations whose proof passed preVerifySignature. Each userOpHash covers the
    // EntryPoint nonce, so an entry can be used for one execution only.
    mapping(bytes32 => bool) public verifiedOps;
    // R4 allowlist
    mapping(address => bool) public allowedTargets;
    mapping(bytes32 => bool) public allowedCodehashes;

    event ContractDeployed(address indexed newContract);
    event OperationPreVerified(bytes32 indexed userOpHash);
    event TargetAllowed(address indexed target, bool allowed);
    event CodehashAllowed(bytes32 indexed codehash, bool allowed);

    constructor(IEntryPoint anEntryPoint, IRegistry aRegistry) {
        _entryPoint = anEntryPoint;
        _registry = aRegistry;
        _owner = msg.sender;
        _disableInitializers();
    }

    receive() external payable {}

    modifier onlyOwner() {
        require(msg.sender == _owner, "Runner: caller is not the owner");
        _;
    }

    function owner() public view returns (address) {
        return _owner;
    }

    function entryPoint() public view virtual override returns (IEntryPoint) {
        return _entryPoint;
    }

    function registry() public view returns (IRegistry) {
        return _registry;
    }

    function initialize(address newOwner) public initializer {
        _owner = newOwner;
    }

    /**
     * Whether a UserOperation may make the Runner run execute(dest, value, ...): no ETH out (R1),
     * neither the EntryPoint nor the Runner itself (R2), and an allowed target (R4). dest == 0
     * deploys a contract, which is allowed.
     */
    function isAllowedCall(address dest, uint256 value) public view returns (bool) {
        if (value != 0) return false;
        if (dest == address(0)) return true;
        if (dest == address(_entryPoint) || dest == address(this)) return false;
        return allowedTargets[dest] || allowedCodehashes[dest.codehash];
    }

    /**
     * execute a transaction; only callable by the EntryPoint, i.e. after the UserOperation passed
     * _validateSignature, and only if isAllowedCall (checked again here)
     * @param dest destination address to call (address(0) deploys `func` as init code)
     * @param value must be 0
     * @param func the calldata to pass in this call
     */
    function execute(
        address dest,
        uint256 value,
        bytes calldata func
    ) external {
        _requireFromEntryPoint();
        require(isAllowedCall(dest, value), "Runner: call not allowed");
        if (dest == address(0)) {
            address newContract = _deployContract(func);
            emit ContractDeployed(newContract);
        } else {
            _call(dest, 0, func);
        }
    }

    function _deployContract(
        bytes memory code
    ) internal returns (address addr) {
        assembly {
            addr := create(0, add(code, 0x20), mload(code))
        }
        require(addr != address(0), "Deployment failed");
    }

    function _call(address target, uint256 value, bytes memory data) internal {
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /**
     * Check a registration proof for one UserOperation, without storing anything.
     * @param signature abi.encode(uint[2] pA, uint[2][2] pB, uint[2] pC, uint256 root): a proof that
     *        a registered leaf is in the tree with `root`, made for the message userOpHash. The
     *        message is not taken from the caller: the public signals are set here to
     *        [root, userOpHash reduced into the field]
     */
    function verifyProof(
        bytes calldata signature,
        bytes32 userOpHash
    ) public view returns (bool) {
        (
            uint[2] memory _pA,
            uint[2][2] memory _pB,
            uint[2] memory _pC,
            uint256 root
        ) = abi.decode(signature, (uint[2], uint[2][2], uint[2], uint256));
        return
            _registry.verify(
                _pA,
                _pB,
                _pC,
                [root, uint256(userOpHash) % SNARK_SCALAR_FIELD]
            );
    }

    /**
     * Authorize one UserOperation before it goes to the bundler. Anyone may submit the proof,
     * but it is only valid for the operation it was made for. Calling it again is a no-op, so a
     * front-running call cannot make the user's call fail.
     */
    function preVerifySignature(
        bytes calldata signature,
        bytes32 userOpHash
    ) external {
        if (verifiedOps[userOpHash]) return;
        require(verifyProof(signature, userOpHash), "Invalid proof");
        verifiedOps[userOpHash] = true;
        emit OperationPreVerified(userOpHash);
    }

    /**
     * The proof was checked in preVerifySignature. Here the operation must also leave the gas to
     * someone else (R3) and call execute with an allowed call, so a disallowed operation is
     * rejected before anything runs: no bundler includes it and no paymaster pays for it. Only
     * calldata, this account's storage and the target's code hash are read (ERC-7562).
     */
    function _validateSignature(
        PackedUserOperation calldata userOp,
        bytes32 userOpHash
    ) internal virtual override returns (uint256 validationData) {
        if (!verifiedOps[userOpHash]) return SIG_VALIDATION_FAILED;
        if (
            userOp.paymasterAndData.length == 0 &&
            userOp.unpackMaxFeePerGas() != 0
        ) return SIG_VALIDATION_FAILED;
        if (!_isAllowedExecute(userOp.callData)) return SIG_VALIDATION_FAILED;
        return SIG_VALIDATION_SUCCESS;
    }

    function _isAllowedExecute(
        bytes calldata callData
    ) internal view returns (bool) {
        if (callData.length < 4 || bytes4(callData[:4]) != this.execute.selector) {
            return false;
        }
        (address dest, uint256 value, ) = abi.decode(
            callData[4:],
            (address, uint256, bytes)
        );
        return isAllowedCall(dest, value);
    }

    // ---- owner (the RunnerFactory) ----

    function setTargetAllowed(address target, bool allowed) external onlyOwner {
        allowedTargets[target] = allowed;
        emit TargetAllowed(target, allowed);
    }

    function setCodehashAllowed(
        bytes32 codehash,
        bool allowed
    ) external onlyOwner {
        allowedCodehashes[codehash] = allowed;
        emit CodehashAllowed(codehash, allowed);
    }

    function withdrawTo(
        address payable to,
        uint256 amount
    ) external onlyOwner {
        (bool success, ) = to.call{value: amount}("");
        require(success, "Runner: withdraw failed");
    }

    function withdrawDepositTo(
        address payable to,
        uint256 amount
    ) external onlyOwner {
        _entryPoint.withdrawTo(to, amount);
    }
}
