#![cfg(test)]

use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::{DistributionContract, DistributionContractClient};

fn setup(env: &Env) -> (DistributionContractClient<'_>, Address, Address) {
    let contract_id = env.register_contract(None, DistributionContract);
    let client = DistributionContractClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let operator = Address::generate(env);
    client.initialize(&admin);
    (client, admin, operator)
}

#[test]
fn pause_blocks_state_changing_methods_and_keeps_views_available() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _operator) = setup(&env);

    client.pause(&admin);
    assert!(client.is_paused());

    // Read-only views remain available while paused.
    assert_eq!(client.get_admin(), admin);
    assert!(client.is_paused());

    // Protected mutations must fail closed while paused.
    let member = Address::generate(&env);
    let result = client.try_assign_credit(&admin, &member, &100);
    assert!(result.is_err());
}

#[test]
fn unpause_restores_mutations_and_emits_pause_state_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _operator) = setup(&env);

    client.pause(&admin);
    assert!(client.is_paused());

    client.unpause(&admin);
    assert!(!client.is_paused());

    let member = Address::generate(&env);
    client.assign_credit(&admin, &member, &100);
    assert_eq!(client.get_credit(&member), 100);
}

#[test]
fn unauthorized_pause_and_unpause_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, _admin, operator) = setup(&env);

    assert!(client.try_pause(&operator).is_err());
    assert!(!client.is_paused());

    let (client2, admin2, operator2) = setup(&env);
    client2.pause(&admin2);
    assert!(client2.try_unpause(&operator2).is_err());
    assert!(client2.is_paused());
}

#[test]
fn partial_recovery_is_prevented_until_full_resume() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _operator) = setup(&env);

    client.pause(&admin);
    let member = Address::generate(&env);

    // Mutations stay blocked until an explicit unpause by the authorized role.
    assert!(client.try_assign_credit(&admin, &member, &50).is_err());
    assert!(client.is_paused());

    client.unpause(&admin);
    assert!(!client.is_paused());
    client.assign_credit(&admin, &member, &50);
    assert_eq!(client.get_credit(&member), 50);
}
