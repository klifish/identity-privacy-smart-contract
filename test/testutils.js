// Shared helpers for the contract tests.
const path = require("path");
const ffjavascript = require("ffjavascript");
const { ethers } = require("hardhat");

const CIRCUITS = path.join(__dirname, "..", "build", "circuits");
const EP_ARTIFACT = "@account-abstraction/contracts/core/EntryPoint.sol:EntryPoint";
const BN254_BASE_FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

// Every proof encoding starts with abi.encode(pA, pB, pC) (256 bytes); a registration proof
// (Runner signature) appends the root.
const coder = ethers.AbiCoder.defaultAbiCoder();
const POINTS = ["uint[2]", "uint[2][2]", "uint[2]"];
const POINTS_BYTES = 256;
const toPlain = (x) => (typeof x === "bigint" ? x : Array.from(x).map(toPlain));

function splitProof(bytes) {
    const b = ethers.getBytes(bytes);
    return { points: toPlain(coder.decode(POINTS, b.slice(0, POINTS_BYTES))), rest: b.slice(POINTS_BYTES) };
}
const joinProof = (points, rest) => ethers.concat([coder.encode(POINTS, points), rest]);

// abi.decode ignores trailing bytes
const withTrailingByte = (bytes) => ethers.concat([bytes, "0x00"]);

// (-A, -B, C) is also valid: e(-A, -B) = e(A, B). Negating a point negates its y coordinate.
function negated(bytes) {
    const { points: [a, b, c], rest } = splitProof(bytes);
    const q = BN254_BASE_FIELD;
    return joinProof([[a[0], q - a[1]], [b[0], [q - b[1][0], q - b[1][1]]], c], rest);
}

// Re-randomization with public data only: A' = A/r1, B' = r1*B + r1*r2*delta, C' = C + r2*A.
let curve;
async function rerandomized(bytes, circuit) {
    curve = curve || (await ffjavascript.buildBn128(true));
    const { G1, G2, Fr } = curve;
    const vk = require(path.join(CIRCUITS, `${circuit}_vk.json`));
    const { points: [a, b, c], rest } = splitProof(bytes);
    const A = G1.fromObject([a[0], a[1], 1n]);
    const B = G2.fromObject([[b[0][1], b[0][0]], [b[1][1], b[1][0]], [1n, 0n]]); // Solidity order is [imaginary, real]
    const C = G1.fromObject([c[0], c[1], 1n]);
    const delta = G2.fromObject(vk.vk_delta_2.map((pair) => pair.map(BigInt)));
    const r1 = Fr.random();
    const r2 = Fr.random();
    const A2 = G1.toObject(G1.toAffine(G1.timesFr(A, Fr.inv(r1))));
    const B2 = G2.toObject(G2.toAffine(G2.add(G2.timesFr(B, r1), G2.timesFr(delta, Fr.mul(r1, r2)))));
    const C2 = G1.toObject(G1.toAffine(G1.add(C, G1.timesFr(A, r2))));
    return joinProof([[A2[0], A2[1]], [[B2[0][1], B2[0][0]], [B2[1][1], B2[1][0]]], [C2[0], C2[1]]], rest);
}

/**
 * Byte-different copies of a valid proof that the verifier still accepts for the same public
 * inputs. A proof bound to its operation must not authorize anything else in any of these forms.
 * @param {string} bytes - proof encoding
 * @param {'commitment'|'register'} circuit - whose verification key (delta) to use
 */
async function proofVariants(bytes, circuit) {
    return {
        "trailing byte": withTrailingByte(bytes),
        "negated (-A,-B,C)": negated(bytes),
        "re-randomized": await rerandomized(bytes, circuit),
    };
}

// A v0.7 PackedUserOperation without paymaster: the account pays the prefund from its balance.
// `overrides` replaces fields, e.g. { gasFees: NO_FEES } or a paymasterAndData.
async function buildUserOp(entryPoint, sender, callData, nonceKey = 0n, overrides = {}) {
    return {
        sender,
        nonce: await entryPoint.getNonce(sender, nonceKey),
        initCode: "0x",
        callData,
        accountGasLimits: ethers.concat([ethers.toBeHex(1_000_000, 16), ethers.toBeHex(200_000, 16)]),
        preVerificationGas: 50_000,
        gasFees: ethers.concat([ethers.toBeHex(1_000_000_000, 16), ethers.toBeHex(10_000_000_000, 16)]),
        paymasterAndData: "0x",
        signature: "0x",
        ...overrides,
    };
}

// maxPriorityFeePerGas = maxFeePerGas = 0: the account pays nothing, the submitter pays their own transaction.
const NO_FEES = ethers.ZeroHash;

// VerifyingPaymaster: `signer` (its verifying signer) signs the operation's hash; the paymaster pays
// the gas. validUntil 0 means no expiry.
async function sponsorUserOp(paymaster, signer, op, { validUntil = 0, validAfter = 0 } = {}) {
    const limits = ethers.concat([await paymaster.getAddress(), ethers.toBeHex(100_000, 16), ethers.toBeHex(0, 16)]);
    const timeRange = coder.encode(["uint48", "uint48"], [validUntil, validAfter]);
    const hash = await paymaster.getHash({ ...op, paymasterAndData: ethers.concat([limits, timeRange]) }, validUntil, validAfter);
    return { ...op, paymasterAndData: ethers.concat([limits, timeRange, await signer.signMessage(ethers.getBytes(hash))]) };
}

module.exports = { CIRCUITS, EP_ARTIFACT, NO_FEES, proofVariants, buildUserOp, sponsorUserOp };
