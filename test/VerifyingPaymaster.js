// What the operator's signature commits the VerifyingPaymaster to: it pays for the operation it was
// signed for, within the signed time range, and nothing else. The contract is the unmodified v0.7
// sample; Runner.js and Deploy.js run sponsored operations through the EntryPoint end to end.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { EP_ARTIFACT, buildUserOp, sponsorUserOp } = require("./testutils");

const PAYMASTER_ARTIFACT = "@account-abstraction/contracts/samples/VerifyingPaymaster.sol:VerifyingPaymaster";
const coder = ethers.AbiCoder.defaultAbiCoder();
const pack128 = (high, low) => ethers.concat([ethers.toBeHex(high, 16), ethers.toBeHex(low, 16)]);

// Copy of `bytes` with `replacement` written at byte offset `at`. paymasterAndData is the paymaster
// [0:20], its verification [20:36] and postOp [36:52] gas limits, abi.encode(validUntil, validAfter)
// [52:116] and the signature.
function overwrite(bytes, at, replacement) {
    const copy = ethers.getBytesCopy(bytes);
    copy.set(ethers.getBytes(replacement), at);
    return ethers.hexlify(copy);
}

describe("VerifyingPaymaster", function () {
    let operator;   // the paymaster's verifying signer and owner
    let other;
    let entryPoint;
    let paymaster;

    // The paymaster's answer to the EntryPoint, validationData = aggregator | validUntil << 160 |
    // validAfter << 208. The EntryPoint reverts unless the aggregator is 0 (AA34) and the block time is
    // within the range (AA32); validUntil 0 means no expiry.
    async function verdict(op, at = paymaster) {
        const [, data] = await at.connect(ethers.provider).validatePaymasterUserOp
            .staticCall(op, ethers.ZeroHash, 0, { from: await entryPoint.getAddress() });
        return {
            signatureFailed: (data & ((1n << 160n) - 1n)) !== 0n,
            validUntil: (data >> 160n) & ((1n << 48n) - 1n),
            validAfter: data >> 208n,
        };
    }
    // The paymaster checks only its own signature, so any sender will do.
    const newOp = async () => buildUserOp(entryPoint, ethers.Wallet.createRandom().address, "0x1234");

    before(async () => {
        [operator, other] = await ethers.getSigners();
        entryPoint = await (await ethers.getContractFactory(EP_ARTIFACT)).deploy();
        paymaster = await (await ethers.getContractFactory(PAYMASTER_ARTIFACT)).deploy(entryPoint, operator.address);
    });

    it("accepts an operation its verifying signer sponsored", async () => {
        expect(await verdict(await sponsorUserOp(paymaster, operator, await newOp())))
            .to.deep.equal({ signatureFailed: false, validUntil: 0n, validAfter: 0n });
    });

    it("rejects a sponsorship signed by another key", async () => {
        expect((await verdict(await sponsorUserOp(paymaster, other, await newOp()))).signatureFailed).to.equal(true);
    });

    it("rejects the signature once any field of the operation changes", async () => {
        const sponsored = await sponsorUserOp(paymaster, operator, await newOp());
        expect((await verdict(sponsored)).signatureFailed).to.equal(false);

        const changes = {
            sender: { sender: other.address },
            nonce: { nonce: sponsored.nonce + 1n },
            initCode: { initCode: ethers.concat([other.address, "0x1234"]) },
            callData: { callData: "0x5678" },
            accountGasLimits: { accountGasLimits: pack128(2_000_000, 200_000) },
            preVerificationGas: { preVerificationGas: 60_000 },
            gasFees: { gasFees: pack128(2_000_000_000, 20_000_000_000) },
            "paymaster verification gas limit": { paymasterAndData: overwrite(sponsored.paymasterAndData, 20, ethers.toBeHex(200_000, 16)) },
            "paymaster postOp gas limit": { paymasterAndData: overwrite(sponsored.paymasterAndData, 36, ethers.toBeHex(50_000, 16)) },
        };
        for (const [field, change] of Object.entries(changes)) {
            expect((await verdict({ ...sponsored, ...change })).signatureFailed, field).to.equal(true);
        }
    });

    it("rejects a sponsorship made for another paymaster with the same signer", async () => {
        const second = await (await ethers.getContractFactory(PAYMASTER_ARTIFACT)).deploy(entryPoint, operator.address);
        const sponsored = await sponsorUserOp(paymaster, operator, await newOp());
        const moved = { ...sponsored, paymasterAndData: overwrite(sponsored.paymasterAndData, 0, await second.getAddress()) };
        expect((await verdict(moved, second)).signatureFailed).to.equal(true);
    });

    it("hands the signed time range to the EntryPoint and rejects a changed one", async () => {
        const now = (await ethers.provider.getBlock("latest")).timestamp;
        const range = { validUntil: now + 3600, validAfter: now };
        const sponsored = await sponsorUserOp(paymaster, operator, await newOp(), range);
        expect(await verdict(sponsored)).to.deep.equal({
            signatureFailed: false, validUntil: BigInt(range.validUntil), validAfter: BigInt(range.validAfter),
        });

        const extended = coder.encode(["uint48", "uint48"], [range.validUntil + 86_400, range.validAfter]);
        expect((await verdict({ ...sponsored, paymasterAndData: overwrite(sponsored.paymasterAndData, 52, extended) })).signatureFailed)
            .to.equal(true);
    });

    // The deployment deploys the paymaster from the operator's address. A paymaster deployed through
    // a contract is owned by that contract, which then has to be able to withdraw.
    it("lets only its owner withdraw the deposit", async () => {
        const amount = ethers.parseEther("1");
        await (await paymaster.deposit({ value: amount })).wait();
        expect(await paymaster.owner()).to.equal(operator.address);

        await expect(paymaster.connect(other).withdrawTo(other.address, amount))
            .to.be.revertedWithCustomError(paymaster, "OwnableUnauthorizedAccount");
        await expect(paymaster.withdrawTo(operator.address, amount)).to.changeEtherBalance(operator, amount);
        expect(await paymaster.getDeposit()).to.equal(0n);
    });
});
