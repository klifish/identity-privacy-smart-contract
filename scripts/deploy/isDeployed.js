// Addresses for the older scripts in scripts/ and simulation/, read from the deployment record
// deployments/<network>.json written by scripts/deploy/deploy.js. The network is HARDHAT_NETWORK
// (set by `npx hardhat run --network ...`), "amoy" by default. New code should use the SDK
// (src/contracts.js) instead.
const fs = require('fs');
const path = require('path');

const NETWORK_NAMES = { polygonAmoy: 'amoy' };

function recordPath() {
    const network = process.env.HARDHAT_NETWORK || 'polygonAmoy';
    return path.join(__dirname, '..', '..', 'deployments', `${NETWORK_NAMES[network] || network}.json`);
}

function contracts() {
    const file = recordPath();
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8')).contracts || {};
}

async function isDeployed(contractName) {
    const address = contracts()[contractName];
    return address !== undefined && address !== '';
}

async function setDeployed() {
    throw new Error('Deployment records are written by scripts/deploy/deploy.js (npm run deploy:amoy)');
}

async function getDeployed(contractName) {
    return contracts()[contractName];
}

async function getRandomRunnerAddress() {
    const runners = contracts().Runner || [];
    return runners[Math.floor(Math.random() * runners.length)];
}

async function getFirstRunnerAddress() {
    return (contracts().Runner || [])[0];
}

const getHasherAddress = () => getDeployed('Hasher');
const getRegistryAddress = () => getDeployed('Registry');
const getRegisterVerifierAddress = () => getDeployed('RegisterVerifier');
const getRunnerFactoryAddress = () => getDeployed('RunnerFactory');
const getAccountFactoryAddress = () => getDeployed('AccountFactory');
const getCommitmentVerifierAddress = () => getDeployed('CommitmentVerifier');
const getVerifyingPaymsaterAddress = () => getDeployed('VerifyingPaymaster');
// The paymaster is deployed directly now; there is no paymaster factory any more.
const getVerifyingPaymsaterFactoryAddress = () => getDeployed('VerifyingPaymasterFactory');

module.exports = {
    isDeployed,
    setDeployed,
    getDeployed,
    getHasherAddress,
    getRegistryAddress,
    getRegisterVerifierAddress,
    getRunnerFactoryAddress,
    getRandomRunnerAddress,
    getFirstRunnerAddress,
    getAccountFactoryAddress,
    getVerifyingPaymsaterAddress,
    getVerifyingPaymsaterFactoryAddress,
    getCommitmentVerifierAddress
};
