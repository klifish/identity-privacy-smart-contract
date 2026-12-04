/**
 * The circuit files in build/circuits, and new Groth16 setups for changed circuits.
 *
 *   npm run build [-- --verify-setup]                     (node scripts/circuits.js build)
 *   npm run circuit:new-setup -- <circuit>... [--force]   (node scripts/circuits.js new-setup)
 *
 * A Groth16 setup is random: it cannot be made again, and the verifier contracts in contracts/ are
 * exported from it. So `build` never makes one. It compiles the circuits (compiling is
 * deterministic) and finds the setup that the verifiers in contracts/ were exported from: the one
 * in build/circuits, or else the one of the deployment in deployments/amoy.json, which it
 * downloads from that deployment's GitHub release and checks against the sha256 in the record.
 * With --verify-setup it also checks that each zkey is a setup of the compiled circuit on the
 * Hermez Powers of Tau (snarkjs zkey verify).
 *
 * A setup is made for a constraint system (the r1cs). Comments do not change it, but the wasm
 * records line numbers: a source whose lines have moved still fits the deployed setup, and
 * build/circuits keeps the deployed wasm, the one in the record.
 *
 * `new-setup` makes a new setup for a circuit whose constraints have changed and writes its zkey,
 * verification key and verifier contract. The Amoy deployment rejects proofs made with it until it
 * is deployed (SDK.md, Changing a circuit).
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const snarkjs = require('snarkjs');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build', 'circuits');
// The deployment whose setups build/circuits gets: its record (with the sha256 of its circuit
// files), the GitHub release with those files, and the sha256 of the r1cs its setups were made for
const DEPLOYMENT = {
  record: path.join(ROOT, 'deployments', 'amoy.json'),
  release: 'https://github.com/klifish/identity-privacy-smart-contract/releases/download/amoy-2026-12',
  r1cs: {
    register: '8195a2f9469a80472349b4af22a18606c7c1765025f92fa83f4cf3db83d01def',
    commitment: '0c9834358c78e4033ef27876548295c02983316b8ab9c7d5f27fee640d43bf54',
  },
};
// Phase 1 of every setup: the Hermez Powers of Tau for up to 2^16 constraints. The blake2b hash is
// the one the snarkjs README lists for this file.
const PTAU = {
  file: path.join(BUILD, 'powersOfTau28_hez_final_16.ptau'),
  url: 'https://circom.info/powersOfTau28_hez_final_16.ptau',
  blake2b: '6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125',
};
// circuit => its verifier contract in contracts/
const VERIFIERS = { register: 'RegisterGroth16Verifier', commitment: 'CommitmentGroth16Verifier' };

// The files of a circuit in build/circuits; wasm, zkey and vk are also the keys in the record.
const filesOf = (name) => ({
  r1cs: `${name}.r1cs`,
  wasm: `${name}_js/${name}.wasm`,
  zkey: `${name}_final.zkey`,
  vk: `${name}_vk.json`,
  compiled: [`${name}.r1cs`, `${name}.sym`, `${name}_js/${name}.wasm`, `${name}_js/generate_witness.js`, `${name}_js/witness_calculator.js`],
});
const verifierFile = (name) => path.join(ROOT, 'contracts', `${VERIFIERS[name]}.sol`);

const digest = (algorithm, bytes) => crypto.createHash(algorithm).update(bytes).digest('hex');
const sha256Of = (file) => (fs.existsSync(file) ? digest('sha256', fs.readFileSync(file)) : null);
// The sha256 of the deployment's circuit files, by file name
const deployedFiles = () => (fs.existsSync(DEPLOYMENT.record)
  ? JSON.parse(fs.readFileSync(DEPLOYMENT.record, 'utf8')).circuits || {} : {});

// The command-line tools of the installed circom2 and snarkjs
const CLI = {
  circom2: path.join(path.dirname(require.resolve('circom2/package.json')), 'cli.js'),
  snarkjs: path.join(path.dirname(require.resolve('snarkjs')), 'cli.cjs'),
};
function run(tool, ...args) {
  const result = spawnSync(process.execPath, [CLI[tool], ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${tool} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

// The same source and compiler always give the same files.
function compile(name, dir) {
  fs.mkdirSync(dir, { recursive: true });
  run('circom2', `circuits/${name}.circom`, '--r1cs', '--wasm', '--sym', '-o', dir);
}

function copy(files, fromDir, toDir) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(toDir, file)), { recursive: true });
    fs.copyFileSync(path.join(fromDir, file), path.join(toDir, file));
  }
}

// Nothing is written unless the file is the expected one.
async function download(url, file, isExpected) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!isExpected(bytes)) throw new Error(`${url} is not the expected file (its hash differs); nothing was written`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, bytes);
  fs.renameSync(`${file}.part`, file);
}

// A setup cannot be made again: a zkey that is not in the release is kept before it is replaced.
function keepAside(file, deployedSha256) {
  const sha256 = sha256Of(file);
  if (sha256 === null || sha256 === deployedSha256) return;
  const kept = file.replace(/\.zkey$/, `.${sha256.slice(0, 8)}.zkey`);
  fs.renameSync(file, kept);
  console.log(`  kept the earlier ${path.basename(file)}, which is not the deployed one, as ${path.basename(kept)}`);
}

// Make build/circuits/<file> the deployment's: download it from the release unless it already is.
async function fetchDeployed(file, deployed) {
  const target = path.join(BUILD, file);
  if (sha256Of(target) === deployed[file]) return;
  if (file.endsWith('.zkey')) keepAside(target, deployed[file]);
  const url = `${DEPLOYMENT.release}/${path.basename(file)}`;
  try {
    await download(url, target, (bytes) => digest('sha256', bytes) === deployed[file]);
  } catch (error) {
    throw new Error(`${error.message}\n(Is DEPLOYMENT.release in scripts/circuits.js the release of the deployment in deployments/amoy.json?)`);
  }
  console.log(`  downloaded ${path.basename(file)} from the release`);
}

// The verifier contract exported from a zkey, under its name in contracts/
function verifierOf(name, zkey, dir) {
  const file = path.join(dir, `${VERIFIERS[name]}.sol`);
  run('snarkjs', 'zkey', 'export', 'solidityverifier', zkey, file);
  return fs.readFileSync(file, 'utf8').replace(/contract\s+\w+\s+{/g, `contract ${VERIFIERS[name]} {`);
}

async function ptau() {
  const isExpected = (bytes) => digest('blake2b512', bytes) === PTAU.blake2b;
  if (fs.existsSync(PTAU.file)) {
    if (isExpected(fs.readFileSync(PTAU.file))) return PTAU.file;
    console.log(`${path.relative(ROOT, PTAU.file)} is not the expected file; downloading it again`);
  }
  console.log(`Downloading the Powers of Tau (76 MB) from ${PTAU.url}`);
  await download(PTAU.url, PTAU.file, isExpected);
  return PTAU.file;
}

/**
 * Bring one circuit's files in build/circuits in line with its source and with contracts/.
 * @returns {Promise<string|null>} the problem, if it could not
 */
async function buildCircuit(name, deployed, tmp) {
  const files = filesOf(name);
  const dir = path.join(tmp, name);
  const local = (file) => path.join(BUILD, file);
  const verifier = `contracts/${VERIFIERS[name]}.sol`;
  const contractVerifier = fs.readFileSync(verifierFile(name), 'utf8');

  compile(name, dir);
  const r1cs = sha256Of(path.join(dir, files.r1cs));
  // (without the deployment's record, only a setup already in build/circuits can be used)
  const isDeployedCircuit = r1cs === DEPLOYMENT.r1cs[name] && [files.wasm, files.zkey, files.vk].every((file) => file in deployed);
  const localZkey = sha256Of(local(files.zkey));
  // build/circuits holds a setup of this circuit: the r1cs there is the one its zkey was made for
  // (the deployed zkey is a setup of the deployed circuit only)
  const hasLocalSetup = r1cs === sha256Of(local(files.r1cs)) && localZkey !== null && fs.existsSync(local(files.vk))
    && (isDeployedCircuit || localZkey !== deployed[files.zkey]);
  const localSetupFits = hasLocalSetup && verifierOf(name, local(files.zkey), dir) === contractVerifier;

  if (localSetupFits && !(isDeployedCircuit && localZkey === deployed[files.zkey])) {
    copy(files.compiled, dir, BUILD);
    console.warn(`${name}: WARNING: build/circuits holds a setup that is not the one of the Amoy deployment, and ${verifier} `
      + 'is its verifier. The deployed verifiers reject its proofs until it is deployed (SDK.md, Changing a circuit).');
    return null;
  }
  if (!localSetupFits) {
    if (!isDeployedCircuit) {
      return hasLocalSetup
        ? `${name}: ${verifier} is not the verifier of build/circuits/${files.zkey}, the setup there of this circuit.`
        : `${name}: the constraints of circuits/${name}.circom are not those of the Amoy deployment, and build/circuits `
          + 'holds no setup of them: the circuit has changed, or the compiler or circomlib has. To make a new setup: '
          + `npm run circuit:new-setup -- ${name} (SDK.md, Changing a circuit). build/circuits was left as it was.`;
    }
    await fetchDeployed(files.zkey, deployed);
    if (verifierOf(name, local(files.zkey), dir) !== contractVerifier) {
      return `${name}: ${verifier} is not the verifier of the deployed setup (build/circuits/${files.zkey}): `
        + 'proofs made with build/circuits would fail it.';
    }
  }

  // The setup of the deployment, with its files
  copy(files.compiled.filter((file) => file !== files.wasm), dir, BUILD);
  await fetchDeployed(files.vk, deployed);
  if (sha256Of(path.join(dir, files.wasm)) === deployed[files.wasm]) {
    copy([files.wasm], dir, BUILD);
  } else {
    await fetchDeployed(files.wasm, deployed);
    console.log(`  circuits/${name}.circom has the deployed constraints but compiles to another wasm (its lines have moved, `
      + 'or its witness code has changed): build/circuits keeps the deployed wasm');
  }
  console.log(`${name}: the setup of the Amoy deployment, and ${verifier} is its verifier`);
  return null;
}

async function build({ verifySetup }) {
  const deployed = deployedFiles();
  if (Object.keys(deployed).length === 0) {
    console.warn(`WARNING: there is no ${path.relative(ROOT, DEPLOYMENT.record)}: only setups already in build/circuits can be used`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'circuits-'));
  const problems = [];
  try {
    for (const name of Object.keys(VERIFIERS)) {
      const problem = await buildCircuit(name, deployed, tmp);
      if (problem) problems.push(problem);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));

  if (verifySetup) {
    const ptauFile = await ptau();
    for (const name of Object.keys(VERIFIERS)) {
      const { r1cs, zkey } = filesOf(name);
      const errors = [];
      const logger = { debug() {}, info() {}, warn: (m) => errors.push(m), error: (m) => errors.push(m) };
      if (await snarkjs.zKey.verifyFromR1cs(path.join(BUILD, r1cs), ptauFile, path.join(BUILD, zkey), logger) !== true) {
        throw new Error(`${name}: ${zkey} is not a setup of the compiled circuit on the Powers of Tau\n${errors.join('\n')}`);
      }
      console.log(`${name}: ${zkey} is a setup of the compiled circuit on the Hermez Powers of Tau`);
    }
  }
}

async function newSetup(names, { force }) {
  const unknown = names.filter((name) => !(name in VERIFIERS));
  if (names.length === 0 || unknown.length > 0) {
    throw new Error(`Name the circuits for the new setup (${Object.keys(VERIFIERS).join(', ')}): npm run circuit:new-setup -- register`);
  }
  const deployed = deployedFiles();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'circuits-'));
  const r1csHashes = {};
  try {
    for (const name of names) {
      compile(name, path.join(tmp, name));
      r1csHashes[name] = sha256Of(path.join(tmp, name, filesOf(name).r1cs));
      if (!force && r1csHashes[name] === DEPLOYMENT.r1cs[name]) {
        throw new Error(`${name} has the constraints of the Amoy deployment (comments do not change them), so a new setup `
          + `would only make contracts/${VERIFIERS[name]}.sol stop matching the deployment. To make one anyway `
          + '(e.g. for a new ceremony), add --force.');
      }
    }

    // Make everything first, then replace the files.
    const ptauFile = await ptau();
    const verifiers = {};
    for (const name of names) {
      const dir = path.join(tmp, name);
      const { r1cs, zkey, vk } = filesOf(name);
      const { nConstraints } = await snarkjs.r1cs.info(path.join(dir, r1cs));
      console.log(`${name}: ${nConstraints} constraints; making a new setup`);
      await snarkjs.zKey.newZKey(path.join(dir, r1cs), ptauFile, path.join(dir, `${name}_0000.zkey`));
      // Two contributions on this machine. snarkjs adds its own random bytes to the entropy given.
      await snarkjs.zKey.contribute(path.join(dir, `${name}_0000.zkey`), path.join(dir, `${name}_0001.zkey`),
        'contribution 1', crypto.randomBytes(32).toString('hex'));
      await snarkjs.zKey.contribute(path.join(dir, `${name}_0001.zkey`), path.join(dir, zkey),
        'contribution 2', crypto.randomBytes(32).toString('hex'));
      run('snarkjs', 'zkey', 'export', 'verificationkey', path.join(dir, zkey), path.join(dir, vk));
      verifiers[name] = verifierOf(name, path.join(dir, zkey), dir);
    }
    for (const name of names) {
      const { zkey, vk, compiled } = filesOf(name);
      keepAside(path.join(BUILD, zkey), deployed[zkey]);
      copy([...compiled, zkey, vk], path.join(tmp, name), BUILD);
      fs.writeFileSync(verifierFile(name), verifiers[name]);
      console.log(`${name}: wrote build/circuits/${zkey}, build/circuits/${vk} and contracts/${VERIFIERS[name]}.sol`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log([
    '',
    'The Amoy deployment rejects proofs made with the new setup. To deploy it (SDK.md, Changing a circuit):',
    '  1. commit the circuit and the new verifier',
    '  2. move deployments/amoy.json away (into deployments/amoy-history.json) and run npm run deploy:amoy',
    '  3. publish the circuit files in a new GitHub release, and in scripts/circuits.js set DEPLOYMENT.release to it',
    `     and DEPLOYMENT.r1cs to ${names.map((name) => `${name}: '${r1csHashes[name]}'`).join(', ')}`,
  ].join('\n'));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const flags = new Set(args.filter((arg) => arg.startsWith('--')));
  const names = args.filter((arg) => !arg.startsWith('--'));
  const allowed = { build: ['--verify-setup'], 'new-setup': ['--force'] }[command];
  const unknownFlags = [...flags].filter((flag) => !(allowed || []).includes(flag));
  if (!allowed || unknownFlags.length > 0 || (command === 'build' && names.length > 0)) {
    throw new Error('Usage: node scripts/circuits.js build [--verify-setup]\n'
      + '       node scripts/circuits.js new-setup <circuit>... [--force]');
  }
  if (command === 'build') await build({ verifySetup: flags.has('--verify-setup') });
  else await newSetup([...new Set(names)], { force: flags.has('--force') });
}

// Exit explicitly: snarkjs leaves worker threads that keep the process alive.
main().then(() => process.exit(0)).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
