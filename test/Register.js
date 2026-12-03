const path = require("path");
const { expect } = require("chai");
const snarkjs = require("snarkjs");
const merkleTree = require('fixed-merkle-tree');
const { setupHasher, hashLeftRightNew } = require('../scripts/utilities/hasher');
const utils = require('../scripts/utils')
const circomlibjs = require("circomlibjs")
const ffjavascript = require("ffjavascript")

describe('Register Circuit', function () {
    const wasm = path.join(__dirname, "..", "build", "circuits", "register_js", "register.wasm");
    const zkey = path.join(__dirname, "..", "build", "circuits", "register_final.zkey");
    const vk = require(path.join(__dirname, "..", "build", "circuits", "register_vk.json"));
    let hasher;
    let babyJub;

    before(async function () {
        hasher = await setupHasher();
        babyJub = await circomlibjs.buildBabyjub();
    });

    it("Should be able to verify a proof", async () => {
        const tree = new merkleTree.MerkleTree(20, [], { hashFunction: (left, right) => hashLeftRightNew(hasher, left, right) });

        const secretBigInt = ffjavascript.utils.leBuff2int((new TextEncoder()).encode("secret"))
        const nullifier = 1n;

        // leaf = Pedersen(secret ‖ nullifier).x
        const packed = await utils.pedersenHashMultipleInputs([secretBigInt, nullifier])
        const leaf = babyJub.F.toObject(babyJub.unpackPoint(packed)[0])

        tree.insert(leaf)
        const { pathElements, pathIndices } = tree.proof(leaf)

        const input = {
            "root": tree.root,
            "message": 42n,
            "nullifier": nullifier,
            "secret": secretBigInt,
            "pathElements": pathElements,
            "pathIndices": pathIndices,
        }

        const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasm, zkey);

        expect(publicSignals).to.deep.equal([tree.root.toString(), "42"]); // [root, message]
        expect(await snarkjs.groth16.verify(vk, publicSignals, proof)).to.equal(true);
        expect(await snarkjs.groth16.verify(vk, [publicSignals[0], "43"], proof)).to.equal(false);
    })
})
