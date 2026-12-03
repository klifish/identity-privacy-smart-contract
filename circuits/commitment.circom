pragma circom 2.0.0;
include "../node_modules/circomlib/circuits/pedersen.circom";

// Proves knowledge of `secret` with commitment = Pedersen(secret).x, and binds the proof
// to `message`. Contracts derive the message from the operation they authorize (a
// userOpHash, or a hash of the new commitment / new data plus a nonce), so a proof, or
// any re-encoded copy of it, cannot be used for another operation.
template Claim() {
    signal input secret;
    signal input message;

    signal output commitment;

    component commitmentHasher = Pedersen(256);

    component secretBits = Num2Bits(256);
    secretBits.in <== secret;

    for (var i = 0; i < 256; i++) {
        commitmentHasher.in[i] <== secretBits.out[i];
    }

    // The x coordinate: the y coordinate alone is shared by (x, y) and (-x, y), and flipping
    // every window's sign bit of the input negates the point, so two secrets would collide.
    commitment <== commitmentHasher.out[0];

    // snarkjs already binds every public input; the square keeps `message` in a constraint
    // regardless of the proving setup.
    signal messageSquare;
    messageSquare <== message * message;
}

component main {public [message]} = Claim();
