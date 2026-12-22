// Pause and recovery coverage for the energy token contract.
//
// Paused state-changing methods (see `pause`/`unpause` in lib.rs):
//   - mint, burn, transfer, approve, transfer_from, and any other
//     balance-mutating entry point guarded by `require_not_paused`.
// Read-only views that remain available while paused:
//   - balance, allowance, total_supply, paused, and other getters.
//
// Authorized roles: the contract admin (set at initialization) is the only
// account permitted to call `pause` and `unpause`. Unauthorized callers must
// fail closed. Recovery sequence across linked contracts:
//   1. Admin pauses the energy token contract.
//   2. Admin pauses the distribution contract (if linked).
//   3. Admin unpauses the distribution contract first, then the energy token
//      contract, so distribution never attempts to move tokens while the token
//      is still paused.
//   4. Verify `paused()` is false on both and that a normal transfer succeeds.
//
// The tests below exercise every protected mutation while paused and the full
// resume flow. They are written against the public contract API so they remain
// valid across storage/event-compatible upgrades.

#![cfg(test)]

use soroban_sdk::{testutils::Address as _, Address, Env};

use crate::{EnergyToken, EnergyTokenClient};

fn setup(env: &Env) -> (EnergyTokenClient<'_>, Address, Address) {
    let admin = Address::generate(env);
    let user = Address::generate(env);
    let contract_id = env.register_contract(None, EnergyToken);
    let client = EnergyTokenClient::new(env, &contract_id);
    client.initialize(&admin);
    (client, admin, user)
}

#[test]
fn pause_blocks_all_state_changing_methods() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, user) = setup(&env);

    // Seed some state before pausing so mutations have something to act on.
    client.mint(&admin, &user, &1_000);
    client.approve(&user, &admin, &500);

    client.pause(&admin);
    assert!(client.paused());

    // Every protected mutation must fail while paused.
    assert!(client.try_mint(&admin, &user, &100).is_err());
    assert!(client.try_burn(&user, &100).is_err());
    assert!(client.try_transfer(&user, &admin, &100).is_err());
    assert!(client.try_approve(&user, &admin, &100).is_err());
    assert!(client.try_transfer_from(&admin, &user, &admin, &100).is_err());

    // Read-only views remain available while paused.
    assert_eq!(client.balance(&user), 1_000);
    assert_eq!(client.allowance(&user, &admin), 500);
    assert_eq!(client.total_supply(), 1_000);
    assert!(client.paused());
}

#[test]
fn unauthorized_pause_and_unpause_fail_closed() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, user) = setup(&env);

    // Non-admin cannot pause.
    assert!(client.try_pause(&user).is_err());
    assert!(!client.paused());

    // Admin pauses, then non-admin cannot unpause.
    client.pause(&admin);
    assert!(client.paused());
    assert!(client.try_unpause(&user).is_err());
    assert!(client.paused());
}

#[test]
fn pause_and_unpause_emit_events() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _user) = setup(&env);

    client.pause(&admin);
    let pause_events = env.events().all();
    assert!(!pause_events.is_empty());

    client.unpause(&admin);
    let unpause_events = env.events().all();
    assert!(unpause_events.len() > pause_events.len());
}

#[test]
fn full_resume_flow_restores_mutations() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, user) = setup(&env);

    client.mint(&admin, &user, &1_000);
    client.pause(&admin);
    assert!(client.try_transfer(&user, &admin, &100).is_err());

    // Recovery: unpause, then confirm normal mutations work again.
    client.unpause(&admin);
    assert!(!client.paused());

    client.transfer(&user, &admin, &100);
    assert_eq!(client.balance(&user), 900);
    assert_eq!(client.balance(&admin), 100);

    client.mint(&admin, &user, &50);
    assert_eq!(client.balance(&user), 950);

    client.burn(&user, &50);
    assert_eq!(client.balance(&user), 900);
}

#[test]
fn double_pause_and_double_unpause_are_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let (client, admin, _user) = setup(&env);

    // Unpausing an already-unpaused contract is a partial/invalid recovery.
    assert!(client.try_unpause(&admin).is_err());

    client.pause(&admin);
    // Pausing twice is rejected to keep state transitions explicit.
    assert!(client.try_pause(&admin).is_err());

    client.unpause(&admin);
    assert!(!client.paused());
}
