// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0;

import "@openzeppelin/contracts/access/Ownable.sol";
import "./MerkleTreeWithHistory.sol";
import "hardhat/console.sol";

interface IVerifier {
    function verifyProof(
        uint[2] calldata _pA,
        uint[2][2] calldata _pB,
        uint[2] calldata _pC,
        uint[2] calldata _pubSignals
    ) external view returns (bool);
}

contract MerkleRegistry is MerkleTreeWithHistory, Ownable {
    mapping(bytes32 => bool) public usedNullifiers; // Track used nullifiers to prevent proof reuse
    IVerifier public immutable verifier;
    // Events
    event UserRegistered(uint256 leaf, uint32 index);
    event ProofVerified(uint root, bool result);

    // event ProofVerified(bytes32 nullifier);

    constructor(
        uint32 _levels,
        IHasher _hasher,
        IVerifier _verifier
    ) MerkleTreeWithHistory(_levels, _hasher) Ownable(msg.sender) {
        verifier = _verifier;
    }

    // Register a new user by inserting a leaf into the Merkle tree. Only the owner (the operator)
    // may do this; otherwise anyone could add a leaf and obtain a valid membership proof.
    function registerUser(uint256 _leaf) external onlyOwner {
        // console.log("Registering leaf:", uint256(_leaf));

        uint32 index = _insert(_leaf);
        // console.log("Leaf inserted at index:", index);
        emit UserRegistered(_leaf, index);
    }

    function verify(
        uint[2] calldata _pA,
        uint[2][2] calldata _pB,
        uint[2] calldata _pC,
        uint[2] calldata _pubSignals
    ) public view returns (bool) {
        require(isKnownRoot(_pubSignals[0]), "Invalid Merkle root");

        bool result = verifier.verifyProof(_pA, _pB, _pC, _pubSignals);
        // emit ProofVerified(_pubSignals[0], result); // todo: if called from runner, it will revert. why?

        return result;
    }

    function getLevels() external view returns (uint32) {
        return levels;
    }

    // Function to verify a proof that a user is registered
    // function verifyProof(
    //     bytes32 nullifier, // Nullifier to ensure one-time proof usage
    //     bytes32 leaf, // The user's hashed identifier (leaf in the Merkle tree)
    //     bytes32[] memory proof, // Merkle proof showing the user's identifier is part of the tree
    //     uint256[] memory positions // Indicates left (0) or right (1) sibling nodes in each proof level
    // ) external {
    //     require(!usedNullifiers[nullifier], "Nullifier has already been used");

    //     // Verify the Merkle proof
    //     require(verifyMerkleProof(leaf, proof, positions), "Invalid Merkle proof");

    //     // Mark the nullifier as used
    //     usedNullifiers[nullifier] = true;

    //     // Emit an event indicating the proof was successfully verified
    //     emit ProofVerified(nullifier);
    // }

    // Function to verify the Merkle proof on-chain
    // function verifyMerkleProof(
    //     bytes32 leaf,
    //     bytes32[] memory proof,
    //     uint256[] memory positions
    // ) public view returns (bool) {
    //     bytes32 computedHash = leaf;

    //     for (uint256 i = 0; i < proof.length; i++) {
    //         if (positions[i] == 0) {
    //             computedHash = hashLeftRight(hasher, computedHash, proof[i]);
    //         } else {
    //             computedHash = hashLeftRight(hasher, proof[i], computedHash);
    //         }
    //     }

    //     // Check if the computed hash matches the current Merkle root
    //     return isKnownRoot(computedHash);
    // }
}
