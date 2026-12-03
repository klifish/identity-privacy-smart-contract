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
contract Runner is BaseAccount, Initializable {
    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    IEntryPoint private immutable _entryPoint;
    IRegistry private immutable _registry;

    address private _owner;

    // UserOperations whose proof passed preVerifySignature. Each userOpHash covers the
    // EntryPoint nonce, so an entry can be used for one execution only.
    mapping(bytes32 => bool) public verifiedOps;

    event ContractDeployed(address indexed newContract);
    event OperationPreVerified(bytes32 indexed userOpHash);

    constructor(IEntryPoint anEntryPoint, IRegistry aRegistry) {
        _entryPoint = anEntryPoint;
        _registry = aRegistry;
        _owner = msg.sender;
        _disableInitializers();
    }

    receive() external payable {}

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

    function _requireFromEntryPointOrOwner() internal view {
        require(
            msg.sender == address(entryPoint()) || msg.sender == _owner,
            "account: not Owner or EntryPoint"
        );
    }

    /**
     * execute a transaction (called directly from owner, or by entryPoint)
     * @param dest destination address to call
     * @param value the value to pass in this call
     * @param func the calldata to pass in this call
     */
    function execute(
        address dest,
        uint256 value,
        bytes calldata func
    ) external {
        _requireFromEntryPointOrOwner();
        if (dest == address(0)) {
            address newContract = _deployContract(func);
            emit ContractDeployed(newContract);
        } else {
            _call(dest, value, func);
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

    /// The proof was checked in preVerifySignature; validation only reads this account's storage.
    function _validateSignature(
        PackedUserOperation calldata,
        bytes32 userOpHash
    ) internal virtual override returns (uint256 validationData) {
        return
            verifiedOps[userOpHash]
                ? SIG_VALIDATION_SUCCESS
                : SIG_VALIDATION_FAILED;
    }
}
