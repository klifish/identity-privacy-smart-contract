const { hashLeftRightNew } = require("./utilities/hasher")

// The empty node of each level of the tree: zeros[0] = zeroElement, zeros[i] = H(zeros[i - 1], zeros[i - 1])
async function buildZeros(hasher, levels, zeroElement) {
    const zeros = [zeroElement]
    for (let i = 1; i <= levels; i++) {
        zeros[i] = hashLeftRightNew(hasher, zeros[i - 1], zeros[i - 1])
    }
    return zeros;
}

module.exports = { buildZeros }
