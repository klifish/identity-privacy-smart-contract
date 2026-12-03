// Groth16 setup (phase 2) for the circuits in build/circuits.
// Usage: node scripts/trust-setup-groth16.js [register] [commitment]   (no argument: both)
// Each run makes new zkeys, so the exported verifier contracts change too.
const snarkjs = require("snarkjs");
const path = require('path');
const fs = require('fs');
const { downloadFile } = require('./downloadUtils');

const circuitsPath = path.join(__dirname, '..', 'build', 'circuits');
const CIRCUITS = ['register', 'commitment'];

(
    async () => {
        try {
            const requested = process.argv.slice(2);
            const unknown = requested.filter((name) => !CIRCUITS.includes(name));
            if (unknown.length > 0) {
                throw new Error(`Unknown circuit(s): ${unknown.join(', ')}. Expected: ${CIRCUITS.join(', ')}`);
            }
            const circuits = requested.length > 0 ? requested : CIRCUITS;

            const ptauUrl = "https://storage.googleapis.com/zkevm/ptau/powersOfTau28_hez_final_16.ptau"
            const ptau_final = "powersOfTau28_hez_final_16.ptau";
            const ptau_path = path.join(circuitsPath, ptau_final);

            if (!fs.existsSync(ptau_path)) {
                console.log(`Downloading ptau file ...`)
                await downloadFile({
                    url: ptauUrl,
                    path: ptau_path,
                })
            } else {
                console.log(`Ptau file already exists: ${ptau_path}, skipping download.`)
            }

            for (const name of circuits) {
                console.log(`Groth16 setup for ${name}...`)
                const prefix = path.join(circuitsPath, name);
                await snarkjs.zKey.newZKey(`${prefix}.r1cs`, ptau_path, `${prefix}_0000.zkey`, console);
                await snarkjs.zKey.contribute(`${prefix}_0000.zkey`, `${prefix}_0001.zkey`, "1st Contributor Name", "1st Contributor Email", console);
                await snarkjs.zKey.contribute(`${prefix}_0001.zkey`, `${prefix}_final.zkey`, "2nd Contributor Name", "2nd Contributor Email", console);
            }

            process.exit(0);

        } catch (e) {
            console.error(e);
            process.exit(1);
        }
    }
)();
