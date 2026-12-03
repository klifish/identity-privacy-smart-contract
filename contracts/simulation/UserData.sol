// SPDX-License-Identifier: MIT
pragma solidity >=0.7.0 <0.9.0;
import "../Commitment.sol";

contract UserData {
    uint256 internal constant SNARK_SCALAR_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    string private data;
    Commitment public commitment;
    // Advances with every update, so an update proof cannot be replayed.
    uint256 public nonce;
    event UserDataCreated(address userDataAddress, address sender);

    constructor(IVerifier _verifier, uint256 _commitment, string memory _data) {
        data = _data;
        commitment = new Commitment(_verifier, _commitment);
        emit UserDataCreated(address(this), msg.sender);
    }

    /// The message an update proof must be made for: it covers the new data and the nonce.
    function updateMessage(
        string calldata _data
    ) public view returns (uint256) {
        return
            uint256(
                keccak256(
                    abi.encode(
                        "UserData.update",
                        block.chainid,
                        address(this),
                        keccak256(bytes(_data)),
                        nonce
                    )
                )
            ) % SNARK_SCALAR_FIELD;
    }

    /// Anyone may submit the update (e.g. through the Runner); the proof decides whether it applies.
    function update(string calldata _data, bytes calldata _proof) external {
        require(commitment.verify(_proof, updateMessage(_data)), "Invalid proof");
        data = _data;
        nonce++;
    }

    function read() external view returns (string memory) {
        return data;
    }
}
