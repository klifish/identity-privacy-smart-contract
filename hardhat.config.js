/** @type import('hardhat/config').HardhatUserConfig */

require('dotenv').config();
// Build API_URL from API_KEY so rotating the key only means editing API_KEY in .env.
// An explicit API_URL in .env (e.g. a different RPC provider) still takes precedence.
if (!process.env.API_URL && process.env.API_KEY) {
  process.env.API_URL = `https://polygon-amoy.g.alchemy.com/v2/${process.env.API_KEY}`;
}
// require("@nomiclabs/hardhat-ethers");
require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

const { API_URL, PRIVATE_KEY } = process.env;

module.exports = {
  solidity: {
    version: "0.8.27",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  // in-process network: `npx hardhat test` needs no node; scripts name their network (--network)
  defaultNetwork: "hardhat",
  networks: {
    hardhat: {},
    localhost: {
      url: "http://127.0.0.1:8545",
      allowUnlimitedContractSize: true, // @kun For testing purposes, we allow unlimited contract sizes
    },
    // Needs API_KEY (or API_URL) and PRIVATE_KEY from .env; only the deployment and the smoke test
    // on Amoy use it. Without them it stays defined but empty, so that the tests and the local node
    // need no .env, and scripts/deploy/operator.js says what is missing.
    polygonAmoy: {
      url: API_URL || '',
      accounts: PRIVATE_KEY ? [PRIVATE_KEY] : [],
    }
  }
};
