pragma circom 2.0.0;

include "../node_modules/circomlib/circuits/bitify.circom";
include "../node_modules/circomlib/circuits/pedersen.circom";
include "merkleTree.circom";

// leaf = Pedersen(secret ‖ nullifier).x
// The x coordinate: the y coordinate alone is shared by (x, y) and (-x, y), so two inputs would collide.
template LeafHasher() {
    signal input secret;
    signal input nullifier;
    signal output leaf;

    component secretBits = Num2Bits(256);
    component nullifierBits = Num2Bits(256);
    secretBits.in <== secret;
    nullifierBits.in <== nullifier;

    component hasher = Pedersen(512);
    for (var i = 0; i < 256; i++) {
        hasher.in[i] <== secretBits.out[i];
        hasher.in[i + 256] <== nullifierBits.out[i];
    }

    leaf <== hasher.out[0];
}

// Proves that Pedersen(secret ‖ nullifier) is a leaf of the registry tree with the given root,
// and binds the proof to `message`. The Runner derives the message from the userOpHash, so a
// proof, or any re-encoded copy of it, can only authorize the operation it was made for.
template Register(levels) {
    signal input root;
    signal input message;

    signal input secret;
    signal input nullifier;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    component leafHasher = LeafHasher();
    leafHasher.secret <== secret;
    leafHasher.nullifier <== nullifier;

    component tree = MerkleTreeChecker(levels);
    tree.leaf <== leafHasher.leaf;
    tree.root <== root;
    for (var i = 0; i < levels; i++) {
        tree.pathElements[i] <== pathElements[i];
        tree.pathIndices[i] <== pathIndices[i];
    }

    // snarkjs already binds every public input; the square keeps `message` in a constraint
    // regardless of the proving setup.
    signal messageSquare;
    messageSquare <== message * message;
}

component main {public [root, message]} = Register(20);
