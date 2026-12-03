// SPDX-License-Identifier: MIT
pragma solidity >=0.7.0 <0.9.0;
import "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import "@account-abstraction/contracts/core/BaseAccount.sol";
import "@account-abstraction/contracts/core/Helpers.sol";
import "./Commitment.sol";
import "hardhat/console.sol";

// An ERC-4337 account controlled by knowledge of a secret instead of a private key.
// Every proof is bound to a message derived from the operation it authorizes: a UserOperation
// (its userOpHash), a commitment rotation (rotationMessage) or an ERC-1271 check
// (signatureMessage). A proof, or any re-encoded copy of it, authorizes nothing else.
contract MyAccount is BaseAccount, Initializable {
    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    bytes4 internal constant ERC1271_MAGIC_VALUE = 0x1626ba7e;

    Commitment public commitmentModule;
    uint256 public countId;

    IEntryPoint private immutable _entryPoint;
    IVerifier private immutable _verifier;

    // UserOperations whose proof passed preVerifySignature. Each userOpHash covers the
    // EntryPoint nonce, so an entry can be used for one execution only.
    mapping(bytes32 => bool) public verifiedOps;

    event MyAccountInitialized(
        IEntryPoint indexed entryPoint,
        uint256 indexed commitmentModule
    );
    event OperationPreVerified(bytes32 indexed userOpHash);
    event ContractDeployed(address indexed newContract);

    constructor(IEntryPoint anEntryPoint, IVerifier aVerifier) {
        _entryPoint = anEntryPoint;
        _verifier = aVerifier;
        _disableInitializers();
    }

    function GetCountId() public view returns (uint256) {
        return countId;
    }

    /// @inheritdoc BaseAccount
    function entryPoint() public view virtual override returns (IEntryPoint) {
        return _entryPoint;
    }

    function CommitmentModule() public view virtual returns (Commitment) {
        return commitmentModule;
    }

    function GetCommitment() public view virtual returns (uint256) {
        return commitmentModule.GetCommitment();
    }

    /**
     * rotate the commitment. Anyone may submit the call: the proof must be made for
     * rotationMessage(_commitment), which also covers countId, so it can install neither another
     * commitment nor be replayed. countId advances only here and tells clients which secret is
     * current: the proof is for secret‖(countId-1), the new commitment for secret‖countId
     * @param proof proof of knowledge of the current commitment's secret
     * @param _commitment the new commitment
     */
    function UpdateCommitment(
        bytes calldata proof,
        uint256 _commitment
    ) external {
        require(
            commitmentModule.verify(proof, rotationMessage(_commitment)),
            "Invalid proof"
        );
        commitmentModule.UpdateCommitment(_commitment);
        countId++;
    }

    /// The message a rotation proof must be made for.
    function rotationMessage(
        uint256 _commitment
    ) public view returns (uint256) {
        return
            _toField(
                keccak256(
                    abi.encode(
                        "MyAccount.UpdateCommitment",
                        block.chainid,
                        address(this),
                        _commitment,
                        countId
                    )
                )
            );
    }

    /**
     * ERC-1271: `signature` is a commitment proof made for signatureMessage(hash). This replaces
     * the former verifyOwnership: the verifier chooses the hash (a challenge), so a proof shown
     * to one verifier cannot be replayed to another.
     */
    function isValidSignature(
        bytes32 hash,
        bytes calldata signature
    ) external view returns (bytes4) {
        return
            commitmentModule.verify(signature, signatureMessage(hash))
                ? ERC1271_MAGIC_VALUE
                : bytes4(0xffffffff);
    }

    /// The message an ERC-1271 proof must be made for. The tag and the account address keep it
    /// apart from UserOperation and rotation messages, so a signed hash authorizes neither.
    function signatureMessage(bytes32 hash) public view returns (uint256) {
        return
            _toField(
                keccak256(
                    abi.encode(
                        "MyAccount.isValidSignature",
                        block.chainid,
                        address(this),
                        hash
                    )
                )
            );
    }

    /**
     * execute a transaction; only callable by the EntryPoint, i.e. after the
     * UserOperation's proof has passed _validateSignature
     * @param dest destination address to call (address(0) deploys `func` as init code)
     * @param value the value to pass in this call
     * @param func the calldata to pass in this call
     */
    function execute(
        address dest,
        uint256 value,
        bytes calldata func
    ) external {
        _requireFromEntryPoint();

        if (dest == address(0)) {
            address newContract = _deployContract(func);
            emit ContractDeployed(newContract);
        } else {
            _call(dest, value, func);
        }
    }

    function _call(address target, uint256 value, bytes memory data) internal {
        (bool success, bytes memory result) = target.call{value: value}(data);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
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

    function initialize(uint256 aCommitment) public virtual initializer {
        _initialize(aCommitment);
    }

    function _initialize(uint256 _commitment) internal virtual {
        commitmentModule = new Commitment(_verifier, _commitment);
        countId = 1; // It is resonable to start from 1 because when the account is created, there is already a commitment
        emit MyAccountInitialized(_entryPoint, _commitment);
    }

    /**
     * Authorize one UserOperation before it goes to the bundler. `signature` is a commitment
     * proof made for the userOpHash, so anyone may submit it, but only for that operation.
     * Calling it again is a no-op, so a front-running call cannot make the owner's call fail.
     */
    function preVerifySignature(
        bytes calldata signature,
        bytes32 userOpHash
    ) external {
        if (verifiedOps[userOpHash]) return;
        require(
            commitmentModule.verify(signature, _toField(userOpHash)),
            "Invalid proof"
        );
        verifiedOps[userOpHash] = true;
        emit OperationPreVerified(userOpHash);
    }

    function _toField(bytes32 value) internal pure returns (uint256) {
        return uint256(value) % SNARK_SCALAR_FIELD;
    }

    // Solidity code in MyAccount.sol
    receive() external payable {}
}
