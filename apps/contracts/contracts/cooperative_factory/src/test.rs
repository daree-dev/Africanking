use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, String};

fn setup(env: &Env) -> (CooperativeFactoryClient<'_>, Address, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let registry = Address::generate(env);
    let factory_id = env.register(CooperativeFactory, ());
    let client = CooperativeFactoryClient::new(env, &factory_id);
    client.initialize(&admin, &registry);
    (client, admin, registry)
}

#[test]
fn test_initialize_sets_admin_and_registry() {
    let env = Env::default();
    let (client, admin, registry) = setup(&env);
    assert_eq!(client.get_admin(), admin);
    assert_eq!(client.get_registry(), registry);
}

#[test]
fn test_register_cooperative_requires_authorized_factory() {
    let env = Env::default();
    let (client, _admin, _registry) = setup(&env);
    let coop_id = String::from_str(&env, "coop-1");
    let token = Address::generate(&env);
    let distribution = Address::generate(&env);
    let governance = Address::generate(&env);

    // Unauthorized caller must be rejected fail-closed.
    let unauthorized = Address::generate(&env);
    let result = client.try_register_cooperative(
        &unauthorized,
        &coop_id,
        &token,
        &distribution,
        &governance,
    );
    assert!(result.is_err());
}

#[test]
fn test_register_cooperative_rejects_duplicate_ids() {
    let env = Env::default();
    let (client, admin, _registry) = setup(&env);
    let coop_id = String::from_str(&env, "coop-dup");
    let token = Address::generate(&env);
    let distribution = Address::generate(&env);
    let governance = Address::generate(&env);

    client.register_cooperative(&admin, &coop_id, &token, &distribution, &governance);

    // Duplicate registration must fail and must not overwrite the existing entry.
    let other_token = Address::generate(&env);
    let other_distribution = Address::generate(&env);
    let other_governance = Address::generate(&env);
    let result = client.try_register_cooperative(
        &admin,
        &coop_id,
        &other_token,
        &other_distribution,
        &other_governance,
    );
    assert!(result.is_err());

    let entry = client.get_cooperative(&coop_id).unwrap();
    assert_eq!(entry.token, token);
    assert_eq!(entry.distribution, distribution);
    assert_eq!(entry.governance, governance);
}

#[test]
fn test_lookup_returns_registered_addresses() {
    let env = Env::default();
    let (client, admin, _registry) = setup(&env);
    let coop_id = String::from_str(&env, "coop-lookup");
    let token = Address::generate(&env);
    let distribution = Address::generate(&env);
    let governance = Address::generate(&env);

    client.register_cooperative(&admin, &coop_id, &token, &distribution, &governance);

    let entry = client.get_cooperative(&coop_id).unwrap();
    assert_eq!(entry.token, token);
    assert_eq!(entry.distribution, distribution);
    assert_eq!(entry.governance, governance);
}

#[test]
fn test_lookup_unknown_cooperative_returns_none() {
    let env = Env::default();
    let (client, _admin, _registry) = setup(&env);
    let missing = String::from_str(&env, "coop-missing");
    assert!(client.get_cooperative(&missing).is_none());
}

#[test]
fn test_registration_emits_versioned_event() {
    let env = Env::default();
    let (client, admin, _registry) = setup(&env);
    let coop_id = String::from_str(&env, "coop-event");
    let token = Address::generate(&env);
    let distribution = Address::generate(&env);
    let governance = Address::generate(&env);

    client.register_cooperative(&admin, &coop_id, &token, &distribution, &governance);

    let events = env.events().all();
    assert!(!events.is_empty());
    // Versioned registration event must be emitted for the cooperative id.
    let found = events.iter().any(|(_, topics, _)| {
        topics.iter().any(|t| t == &coop_id)
    });
    assert!(found);
}

#[test]
fn test_discovery_is_bounded() {
    let env = Env::default();
    let (client, admin, _registry) = setup(&env);
    let limit: u32 = 2;

    for i in 0..5u32 {
        let coop_id = String::from_str(&env, &format!("coop-{}", i));
        let token = Address::generate(&env);
        let distribution = Address::generate(&env);
        let governance = Address::generate(&env);
        client.register_cooperative(&admin, &coop_id, &token, &distribution, &governance);
    }

    let page = client.list_cooperatives(&0, &limit);
    assert_eq!(page.len(), limit);
}
