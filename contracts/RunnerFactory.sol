// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import "@openzeppelin/contracts/utils/Create2.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import "./Runner.sol";

// Creates Runners and owns them: the admin manages every Runner through this factory.
contract RunnerFactory {
    Runner public runnerImplementation;
    address public admin;

    event RunnerCreated(address runnerAddress);
    event AdminChanged(address indexed previousAdmin, address indexed newAdmin);

    modifier onlyAdmin() {
        require(msg.sender == admin, "Only admin can call this function");
        _;
    }

    constructor(IEntryPoint _entryPoint, IRegistry aRegistry) {
        admin = msg.sender;
        runnerImplementation = new Runner(_entryPoint, aRegistry);
    }

    /// Hand the admin role to another key (e.g. after rotating the deployer key).
    function setAdmin(address newAdmin) external onlyAdmin {
        require(newAdmin != address(0), "Invalid admin");
        emit AdminChanged(admin, newAdmin);
        admin = newAdmin;
    }

    function updateRunnerImplementation(
        address payable newImpl
    ) public onlyAdmin {
        runnerImplementation = Runner(newImpl);
    }

    function createRunner() public onlyAdmin returns (Runner ret) {
        ret = Runner(
            payable(
                new ERC1967Proxy(
                    address(runnerImplementation),
                    abi.encodeWithSignature(
                        "initialize(address)",
                        address(this)
                    )
                )
            )
        );
        emit RunnerCreated(address(ret));
    }

    /// Withdraw ETH held by a Runner to the admin.
    function withdrawFromRunner(
        address payable runnerAddress,
        uint256 amount
    ) public onlyAdmin {
        Runner(runnerAddress).withdrawTo(payable(admin), amount);
    }

    /// Withdraw a Runner's EntryPoint deposit to the admin.
    function withdrawDepositFromRunner(
        address payable runnerAddress,
        uint256 amount
    ) public onlyAdmin {
        Runner(runnerAddress).withdrawDepositTo(payable(admin), amount);
    }

    /// Allow or disallow members to make a Runner call a fixed contract.
    function allowRunnerTarget(
        address payable runnerAddress,
        address target,
        bool allowed
    ) external onlyAdmin {
        Runner(runnerAddress).setTargetAllowed(target, allowed);
    }

    /// Allow or disallow calls to every contract with this code hash (per-user contracts such as UserData).
    function allowRunnerCodehash(
        address payable runnerAddress,
        bytes32 codehash,
        bool allowed
    ) external onlyAdmin {
        Runner(runnerAddress).setCodehashAllowed(codehash, allowed);
    }

    function createAccount() public onlyAdmin returns (Runner ret) {
        ret = createRunner();
    }
}
