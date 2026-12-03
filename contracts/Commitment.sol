// SPDX-License-Identifier: MIT
pragma solidity >=0.7.0 <0.9.0;

// Interface definition for a Zero-Knowledge Proof verifier.
// Public signals of the commitment circuit: [commitment, message].
interface IVerifier {
    function verifyProof(
        uint[2] calldata _pA,
        uint[2][2] calldata _pB,
        uint[2] calldata _pC,
        uint[2] calldata _pubSignals
    ) external view returns (bool);
}

// Stores a commitment to a secret and checks zero-knowledge proofs of knowledge of that secret.
// Each proof is bound to a message: the contract that owns this module derives the message from
// the operation being authorized, so a proof only ever authorizes that one operation.
contract Commitment {
    uint256 commitment;

    IVerifier public immutable verifier;
    // The contract that created this module (a MyAccount or a UserData). Only it may replace the
    // commitment; it checks the proof for the replacement itself.
    address public immutable owner;

    constructor(IVerifier _verifier, uint256 _commitment) {
        verifier = _verifier;
        commitment = _commitment;
        owner = msg.sender;
    }

    function GetCommitment() public view returns (uint256) {
        return commitment;
    }

    function UpdateCommitment(uint256 _commitment) public onlyOwner {
        commitment = _commitment;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "Commitment: caller is not the owner");
        _;
    }

    /**
     * Check a proof of knowledge of the current commitment's secret, made for `_message`.
     * @param _proof abi.encode(uint[2] pA, uint[2][2] pB, uint[2] pC); the public signals are
     *        not taken from the caller but set here to [current commitment, _message]
     * @param _message the message the caller derived from the operation being authorized
     */
    function verify(
        bytes calldata _proof,
        uint256 _message
    ) public view returns (bool) {
        (uint[2] memory _pA, uint[2][2] memory _pB, uint[2] memory _pC) = abi
            .decode(_proof, (uint[2], uint[2][2], uint[2]));
        return verifier.verifyProof(_pA, _pB, _pC, [commitment, _message]);
    }
}
