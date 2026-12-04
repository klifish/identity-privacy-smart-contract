# Identity Privacy SDK

基于零知识证明和 EIP-4337 账户抽象的隐私身份管理 SDK。

## 安装

```bash
# 从 npm 安装 (发布后)
npm install identity-privacy-sdk

# 或从本地安装
npm install /path/to/identity-privacy-smart-contract

# 或使用 npm link (开发模式)
cd /path/to/identity-privacy-smart-contract
npm link

cd /path/to/your-project
npm link identity-privacy-sdk
```

## 快速开始

```javascript
const sdk = require('identity-privacy-sdk');

// 或导入单独模块
const { IdentityClient } = require('identity-privacy-sdk/identity');
const { UserOpClient } = require('identity-privacy-sdk/userOp');
const { ZKPClient } = require('identity-privacy-sdk/zkp');
```

## 模块说明

### 1. Identity 模块 - 身份管理

```javascript
const { IdentityClient } = require('identity-privacy-sdk/identity');

// 创建客户端
const identityClient = new IdentityClient({
  rpcUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY',
  privateKey: 'YOUR_PRIVATE_KEY',
  accountFactoryAddress: '0x...',
  registryAddress: '0x...',
});

// 创建智能账户
const result = await identityClient.createSmartAccount('my-secret', {
  salt: 1,
  countId: 0,
});
console.log('Smart Account:', result.address);

// 注册用户到 Merkle 树（只有注册表的 owner，即部署它的运营方账户，才能注册）
const registerResult = await identityClient.registerUser(
  'my-secret',
  0n // nullifier
);
console.log('Registered, leaf:', registerResult.leaf);

// 获取所有已注册的叶子节点
const leaves = await identityClient.getRegisteredLeaves();
```

### 2. UserOp 模块 - EIP-4337 操作

```javascript
const { UserOpClient, getCallData, getDefaultUserOp, randomNonceKey } = require('identity-privacy-sdk/userOp');

// 创建客户端
const userOpClient = new UserOpClient({
  rpcUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY',
  bundlerUrl: 'https://polygon-amoy.g.alchemy.com/v2/YOUR_API_KEY',
  entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  chainId: 80002,
});

// 创建默认 UserOperation
const userOp = getDefaultUserOp(senderAddress, paymasterAddress);

// 设置调用数据
const callData = getCallData(
  targetContract,
  0, // value
  encodedFunctionCall
);
userOp.callData = callData;

// 填充并估算 gas
// 发给共享的 Runner 时用随机 nonce key：所有人共用一个 nonce 序列会互相顶掉
const filledUserOp = await userOpClient.fillUserOp(userOp, { nonceKey: randomNonceKey() });

// 计算 hash
const hash = userOpClient.getUserOpHash(filledUserOp);

// 发送到 Bundler
const result = await userOpClient.sendUserOperation(filledUserOp);

// 等待打包
const txHash = await userOpClient.waitForUserOperation(result.result);
```

### 3. ZKP 模块 - 零知识证明

每个证明都绑定一条消息 `message`，只能授权这条消息对应的那一个操作。消息由合约根据实际操作算出，换一个操作（哪怕只改了证明的字节）证明就无效：

| 证明用来 | message |
| --- | --- |
| 通过 Runner 或 MyAccount 执行 UserOperation | `messageFromHash(userOpHash)` |
| 轮换 MyAccount 的 commitment | `await myAccount.rotationMessage(newCommitment)` |
| ERC-1271 签名（`isValidSignature`） | `await myAccount.signatureMessage(hash)` |
| 更新 UserData | `await userData.updateMessage(newData)` |

```javascript
const { ZKPClient, messageFromHash } = require('identity-privacy-sdk/zkp');

// 创建客户端
const zkpClient = new ZKPClient({
  circuitsPath: '/path/to/build/circuits',
  merkleTreeLevel: 20,
});

// 生成注册证明 (Merkle 树成员资格证明)，用于让 Runner 执行这个 UserOperation
const proof = await zkpClient.generateRegistrationProof({
  secret: 'my-secret',
  nullifier: 0n,
  leaves: [leaf1, leaf2, leaf3], // 所有已注册的叶子
  message: messageFromHash(userOpHash),
});

console.log('Runner signature:', proof.proof); // abi.encode(pA, pB, pC, root)
console.log('Merkle root:', proof.root);

// 生成承诺证明，例如更新 UserData 的数据
const commitmentProof = await zkpClient.generateCommitmentProof('my-secret', {
  domain: 'UserData',
  message: await userData.updateMessage(newData),
});
```

### 4. Contracts 模块 - 合约地址管理

```javascript
const { ContractAddresses, ABIs } = require('identity-privacy-sdk/contracts');

// 从部署记录加载地址（默认 deployments/amoy.json，即当前的 Amoy 部署；network: 'localhost' 读 deployments/localhost.json）
// 浏览器里没有文件系统，默认使用打包进 SDK 的 Amoy 地址（同样来自 deployments/amoy.json，也导出为 POLYGON_AMOY_ADDRESSES）
const contracts = new ContractAddresses({ network: 'amoy' });
// 或指定记录文件
// new ContractAddresses({ deployedContractsPath: '/path/to/deployments/amoy.json' });

// 获取各种合约地址
const registry = contracts.getRegistry();
const accountFactory = contracts.getAccountFactory();
const paymaster = contracts.getVerifyingPaymaster();
const entryPoint = contracts.getEntryPoint();

// 手动设置地址
contracts.set('Registry', '0x...');

// 使用 ABI
const { ethers } = require('ethers');
const registryContract = new ethers.Contract(registry, ABIs.MerkleRegistry, provider);
```

### 部署（运营方）

整套合约用一个函数部署：verifier、Hasher、Registry、EntryPoint（链上已有 v0.7 的就直接用）、两个工厂、一个 Runner、VerifyingPaymaster 及其押金，再把 UserData 的代码哈希加进 Runner 白名单。每部署完一步就写一次记录；记录里已有、链上有代码的合约不会重复部署，所以中途失败后重跑即可。最后检查合约之间的连接，并用 `build/circuits` 现场生成证明，确认链上 verifier 接受。

```bash
npm run deploy:local                       # 本地节点（npx hardhat node），记录写到 deployments/localhost.json（不纳入 git）
PAYMASTER_DEPOSIT=5 npm run deploy:amoy    # Amoy，私钥取自 .env 的 PRIVATE_KEY，记录写到 deployments/amoy.json
```

部署者（operator）同时是 Registry 的 owner（只有它能注册成员）、RunnerFactory 的 admin（维护 Runner 白名单、取钱）和 paymaster 的签名者。记录里还存着电路文件的 sha256：之后重跑时，如果本地 `build/circuits` 和记录不一致，脚本会拒绝继续。当前 Amoy 部署的电路文件（和链上 verifier 配套）作为 GitHub release `amoy-2026-12` 的附件发布，附 SHA256SUMS。

部署后做一次冒烟测试，按应用的方式用一遍：operator 注册一个新成员，成员经 Runner 部署一个 UserData 再更新它，两次操作都由 paymaster 赞助；在公网上经 ERC-4337 bundler 提交，bundler 会检查 ERC-7562 的验证规则。每跑一次，注册表里多一个成员（它的 secret 不保留）。

```bash
npm run smoke:local    # 本地节点：没有 bundler，operator 直接调 handleOps
npm run smoke:amoy     # Amoy：bundler 用 .env 的 BUNDLER_URL，默认是 Alchemy 的 URL（RPC 和 bundler 是同一个地址）
```

在代码里调用：

```javascript
const { deploySystem, artifactsFromDir } = require('identity-privacy-sdk').deploy;

const record = await deploySystem(operatorSigner, {
  artifacts: artifactsFromDir('./artifacts'),   // npx hardhat compile 的输出
  record: previousRecord,                        // 可选：接着上次的记录部署
  save: (r) => fs.writeFileSync(file, JSON.stringify(r, null, 2)),
  paymasterDeposit: ethers.parseEther('5'),
  allowTargets: { MyApp: '0x...' },              // 可选：成员可以经 Runner 调用的固定合约
});
```

### 5. Utils 模块 - 工具函数

```javascript
const {
  computePedersenHash,
  pedersenHashMultipleInputs,
  groth16ExportSolidityCallData,
  createProvider,
  createSigner,
} = require('identity-privacy-sdk/utils');

// 计算 Pedersen 哈希
const hash = await computePedersenHash('my-secret');

// 多输入哈希
const multiHash = await pedersenHashMultipleInputs([secret, nullifier]);

// 创建 provider 和 signer
const provider = createProvider('https://...');
const signer = createSigner('0x...privateKey', provider);
```

## 完整使用示例

### 创建智能账户并注册

```javascript
const sdk = require('identity-privacy-sdk');
const { ethers } = require('ethers');

async function main() {
  // 配置
  const config = {
    rpcUrl: process.env.API_URL,
    privateKey: process.env.PRIVATE_KEY,
    accountFactoryAddress: '0x...',
    registryAddress: '0x...',
  };

  // 1. 创建 Identity 客户端
  const identityClient = new sdk.identity.IdentityClient(config);

  // 2. 创建智能账户
  const secret = 'user-secret-phrase';
  const { address, deployed } = await identityClient.createSmartAccount(secret);
  console.log(`Smart account: ${address} (deployed: ${deployed})`);

  // 3. 注册到 Merkle 树（只有注册表的 owner 能注册）
  const nullifier = 0n;
  const { leaf, alreadyRegistered } = await identityClient.registerUser(secret, nullifier);
  console.log(`Registered with leaf: ${leaf}`);

  // 4. 之后每个经 Runner 执行的操作都要一份为它的 userOpHash 生成的证明，见下一节
}

main().catch(console.error);
```

### 经 Runner 发送 UserOperation

Runner 是所有注册成员共用的账户，只做这些事，不合规的 UserOp 在验证阶段就会被拒绝（`AA24 signature error`）：

- 只调用 `execute`，并且 `value` 必须为 0：Runner 不往外转 ETH。
- 不调用 EntryPoint，也不调用 Runner 自己。
- Runner 不付 gas：UserOp 要么带 paymaster，要么把 `maxFeePerGas` 设为 0（提交者自己付交易费）。
- 只调用白名单里的合约：固定合约按地址，每个用户一份的合约（如 UserData）按代码哈希，由运营方通过 RunnerFactory 维护（`allowRunnerTarget`、`allowRunnerCodehash`）。部署合约（`dest` 为零地址）不受限制。
- 给 paymaster 签名前，可以先用 `runner.isAllowedCall(dest, value)` 检查。

经 Runner 调用的合约，`msg.sender` 对所有成员都是 Runner，所以区分用户的授权要用证明（像 UserData 那样），不能用 `msg.sender`。

证明要绑定 userOpHash，所以必须等 UserOp 的其他字段（包括 paymaster 数据）都定下来之后再生成。userOpHash 不包含 `signature` 字段，所以没有循环依赖。

```javascript
const sdk = require('identity-privacy-sdk');
const { ethers } = require('ethers');

async function sendUserOp(signer, identityClient, secret, nullifier) {
  const userOpClient = new sdk.userOp.UserOpClient({
    rpcUrl: process.env.API_URL,
    bundlerUrl: process.env.BUNDLER_URL,
    entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    chainId: 80002,
  });

  // 1. 组装 UserOp (例如: 调用合约的 increment 函数)
  const userOp = sdk.userOp.getDefaultUserOp(runnerAddress, paymasterAddress);
  const iface = new ethers.Interface(['function increment()']);
  userOp.callData = sdk.userOp.getCallData(counterAddress, 0, iface.encodeFunctionData('increment'));

  // 2. 填充 nonce 和 gas；Runner 是共享账户，每次用新的随机 nonce key
  const filledOp = await userOpClient.fillUserOp(userOp, { nonceKey: sdk.userOp.randomNonceKey() });
  // （如果用 VerifyingPaymaster，在这里加上 paymaster 签名）

  // 3. 为这个 userOpHash 生成注册证明
  const userOpHash = userOpClient.getUserOpHash(filledOp);
  const zkpClient = new sdk.zkp.ZKPClient({ circuitsPath: './build/circuits' });
  const { proof } = await zkpClient.generateRegistrationProof({
    secret,
    nullifier,
    leaves: await identityClient.getRegisteredLeaves(),
    message: sdk.zkp.messageFromHash(userOpHash),
  });

  // 4. 预验证：谁提交都行，但它只对这一个 userOpHash 有效
  const runner = new ethers.Contract(runnerAddress, sdk.contracts.ABIs.Runner, signer);
  await (await runner.preVerifySignature(proof, userOpHash)).wait();

  // 5. 发送（验证阶段只查预验证记录，signature 字段可以带上证明，也可以留空）
  filledOp.signature = proof;
  const result = await userOpClient.sendUserOperation(filledOp);
  console.log('UserOp hash:', result.result);

  // 等待确认
  const txHash = await userOpClient.waitForUserOperation(result.result);
  console.log('Transaction hash:', txHash);
}
```

## 发布到 NPM

```bash
# 1. 登录 npm
npm login

# 2. 更新版本号
npm version patch  # 或 minor, major

# 3. 发布
npm publish

# 4. 发布带 scope 的包 (如 @your-org/identity-privacy-sdk)
npm publish --access public
```

## 本地开发

```bash
# 在 SDK 目录
npm link

# 在使用 SDK 的项目目录
npm link identity-privacy-sdk

# 取消链接
npm unlink identity-privacy-sdk
```

## 测试

SDK 包含完整的单元测试，使用 Mocha 测试框架。

```bash
# 运行所有测试
npm test

# 运行单个模块测试
npm run test:utils       # 工具函数测试
npm run test:identity    # 身份模块测试
npm run test:userOp      # UserOperation 模块测试
npm run test:contracts   # 合约模块测试

# 运行测试覆盖率报告 (需要安装 nyc)
npm run test:coverage
```

### 测试结构

```
test/sdk/
├── utils.test.js      # 工具函数测试 (bitsToNum, computePedersenHash, etc.)
├── identity.test.js   # 身份模块测试 (calculateLeaf, IdentityClient)
├── userOp.test.js     # UserOp 测试 (packUserOp, getUserOpHash, etc.)
└── contracts.test.js  # 合约模块测试 (ContractAddresses, ABIs)
```

### 当前测试覆盖

- **Utils**: 位运算、Pedersen 哈希、地址转换等
- **Identity**: Merkle 叶子计算、客户端创建
- **UserOp**: UserOperation 打包、哈希计算、编码
- **Contracts**: 地址管理、ABI 验证

## API 参考

详细的 API 文档请参考 TypeScript 类型定义文件: `src/types/index.d.ts`

## 依赖

- `ethers` ^6.0.0 - 以太坊交互
- `snarkjs` ^0.7.5 - 零知识证明
- `circomlibjs` ^0.1.7 - Circom 密码学库
- `fixed-merkle-tree` ^0.7.3 - Merkle 树实现

## License

ISC
