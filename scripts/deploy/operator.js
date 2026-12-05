/**
 * The operator signer for the scripts in scripts/deploy.
 *
 * On a public network they sign with a plain ethers wallet instead of Hardhat's signer. Hardhat's
 * automatic fees take the priority fee from the latest block alone (its median reward); on Polygon
 * Amoy a deployment sent that way stayed pending for more than ten minutes while blocks were
 * nearly empty, and a replacement with a higher fee was mined at once. ethers takes the priority
 * fee from eth_maxPriorityFeePerGas and sets maxFeePerGas = 2 * baseFee + priority fee.
 */
const LOCAL_NETWORKS = ['hardhat', 'localhost'];

async function operatorSigner(hre) {
  if (LOCAL_NETWORKS.includes(hre.network.name)) {
    const [signer] = await hre.ethers.getSigners();
    return signer;
  }
  // hardhat.config.js leaves the URL and the accounts of polygonAmoy empty when .env lacks them
  const { url, accounts } = hre.network.config;
  const missing = [];
  if (!url) missing.push('an RPC URL (API_KEY or API_URL in .env)');
  if (!Array.isArray(accounts) || accounts.length === 0) missing.push('the operator key (PRIVATE_KEY in .env)');
  if (missing.length > 0) {
    throw new Error(`Network ${hre.network.name} needs ${missing.join(' and ')}`);
  }
  return new hre.ethers.Wallet(accounts[0], new hre.ethers.JsonRpcProvider(url));
}

module.exports = { operatorSigner, LOCAL_NETWORKS };
