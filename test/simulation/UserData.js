const { ethers } = require("hardhat");
const { expect } = require("chai");
const { computePedersenHash } = require("../../scripts/utils");
const { ZKPClient } = require("../../src/zkp");
const { CIRCUITS, proofVariants } = require("../testutils");

describe("UserData", function () {

    let verifierAddress;
    let verifier;
    let secret = "hello world";
    let userDataAddress;
    let userData;
    const zkp = new ZKPClient({ circuitsPath: CIRCUITS });

    // Commitment proof made for updateMessage(data), i.e. for writing exactly `data` at the current nonce.
    const updateProof = async (secretString, data) =>
        (await zkp.generateCommitmentProof(secretString, { message: await userData.updateMessage(data) })).proof;

    it("Should be able deploy a Commitment Verifier", async function () {
        const VerifierContract = await ethers.getContractFactory("CommitmentGroth16Verifier");
        verifier = await VerifierContract.deploy();
        await verifier.waitForDeployment();
        verifierAddress = verifier.target;
    })

    it("Should be able to deploy a UserData contract", async function () {
        const commitment = await computePedersenHash(secret);
        const UserDataContract = await ethers.getContractFactory("UserData");
        userData = await UserDataContract.deploy(verifierAddress, commitment, "My User Data");
        await userData.waitForDeployment();
        userDataAddress = userData.target;
    })

    it("Should reject an update proof from the wrong secret", async function () {
        await expect(userData.update("data", await updateProof(secret + "1", "data"))).to.be.revertedWith("Invalid proof");
    })

    it("Should be able to update the data", async function () {
        const newData = "My New User Data";

        await (await userData.update(newData, await updateProof(secret, newData))).wait();

        expect(await userData.read()).to.equal(newData);
        expect(await userData.nonce()).to.equal(1n);
    })

    // An update proof covers the data and the nonce: it can neither write other data nor be replayed.
    it("Should not let an update proof write other data or be replayed", async function () {
        const attacker = (await ethers.getSigners())[2];
        const proof = await updateProof(secret, "owner's data");

        const copies = { "as is": proof, ...(await proofVariants(proof, "commitment")) };
        for (const [name, copy] of Object.entries(copies)) {
            await expect(userData.connect(attacker).update("attacker's data", copy), name).to.be.revertedWith("Invalid proof");
        }

        // Relaying the owner's update is fine (the Runner does exactly that), but only once.
        await (await userData.connect(attacker).update("owner's data", proof)).wait();
        expect(await userData.read()).to.equal("owner's data");
        await expect(userData.update("owner's data", proof)).to.be.revertedWith("Invalid proof");
    })

    // The commitment module belongs to the UserData contract; nobody else may replace its commitment.
    it("Should not let anyone replace the UserData commitment", async function () {
        const attacker = (await ethers.getSigners())[2];
        const commitmentModule = await ethers.getContractAt("Commitment", await userData.commitment());
        const commitmentBefore = await commitmentModule.GetCommitment();

        await expect(
            commitmentModule.connect(attacker).UpdateCommitment(await computePedersenHash("attacker"))
        ).to.be.revertedWith("Commitment: caller is not the owner");

        expect(await commitmentModule.GetCommitment()).to.be.equal(commitmentBefore);
        expect(await commitmentModule.owner()).to.be.equal(await userData.getAddress());
    })
});
