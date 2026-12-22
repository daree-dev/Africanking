#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, String, Vec};

/// Version tag emitted with every registry event so indexers can evolve safely.
pub const REGISTRY_EVENT_VERSION: u32 = 1;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CooperativeRecord {
    pub cooperative_id: String,
    pub token: Address,
    pub distribution: Address,
    pub governance: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegistrationEvent {
    pub version: u32,
    pub cooperative_id: String,
    pub token: Address,
    pub distribution: Address,
    pub governance: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Factory,
    Count,
    Record(String),
    IdAt(u32),
}

#[contract]
pub struct CooperativeRegistry;

#[contractimpl]
impl CooperativeRegistry {
    /// One-time initialization binding the registry to the authorized factory.
    pub fn initialize(env: Env, factory: Address) {
        if env.storage().instance().has(&DataKey::Factory) {
            panic!("registry already initialized");
        }
        env.storage().instance().set(&DataKey::Factory, &factory);
        env.storage().instance().set(&DataKey::Count, &0u32);
    }

    /// Register a cooperative. Only the authorized factory may call this.
    /// Duplicate cooperative IDs are rejected without overwriting existing entries.
    pub fn register(
        env: Env,
        cooperative_id: String,
        token: Address,
        distribution: Address,
        governance: Address,
    ) {
        let factory: Address = env
            .storage()
            .instance()
            .get(&DataKey::Factory)
            .expect("registry not initialized");
        factory.require_auth();

        let key = DataKey::Record(cooperative_id.clone());
        if env.storage().persistent().has(&key) {
            panic!("cooperative already registered");
        }

        let record = CooperativeRecord {
            cooperative_id: cooperative_id.clone(),
            token: token.clone(),
            distribution: distribution.clone(),
            governance: governance.clone(),
        };
        env.storage().persistent().set(&key, &record);

        let count: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&DataKey::IdAt(count), &cooperative_id);
        env.storage().instance().set(&DataKey::Count, &(count + 1));

        env.events().publish(
            (String::from_str(&env, "cooperative_registered"), REGISTRY_EVENT_VERSION),
            RegistrationEvent {
                version: REGISTRY_EVENT_VERSION,
                cooperative_id,
                token,
                distribution,
                governance,
            },
        );
    }

    /// Public lookup of a registered cooperative record.
    pub fn get(env: Env, cooperative_id: String) -> Option<CooperativeRecord> {
        env.storage()
            .persistent()
            .get(&DataKey::Record(cooperative_id))
    }

    pub fn token_of(env: Env, cooperative_id: String) -> Option<Address> {
        Self::get(env, cooperative_id).map(|r| r.token)
    }

    pub fn distribution_of(env: Env, cooperative_id: String) -> Option<Address> {
        Self::get(env, cooperative_id).map(|r| r.distribution)
    }

    pub fn governance_of(env: Env, cooperative_id: String) -> Option<Address> {
        Self::get(env, cooperative_id).map(|r| r.governance)
    }

    pub fn is_registered(env: Env, cooperative_id: String) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Record(cooperative_id))
    }

    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    /// Bounded discovery: list cooperative IDs in [start, start + limit).
    /// `limit` is capped to keep reads bounded.
    pub fn list(env: Env, start: u32, limit: u32) -> Vec<String> {
        const MAX_LIMIT: u32 = 50;
        let total = Self::count(env.clone());
        let mut out = Vec::new(&env);
        if start >= total {
            return out;
        }
        let capped = if limit > MAX_LIMIT { MAX_LIMIT } else { limit };
        let end = if start + capped > total {
            total
        } else {
            start + capped
        };
        let mut i = start;
        while i < end {
            if let Some(id) = env
                .storage()
                .persistent()
                .get::<DataKey, String>(&DataKey::IdAt(i))
            {
                out.push_back(id);
            }
            i += 1;
        }
        out
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Events};
    use soroban_sdk::{vec, Env, IntoVal, Symbol};

    fn setup() -> (Env, CooperativeRegistryClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, CooperativeRegistry);
        let client = CooperativeRegistryClient::new(&env, &contract_id);
        let factory = Address::generate(&env);
        client.initialize(&factory);
        (env, client, factory)
    }

    fn id(env: &Env, s: &str) -> String {
        String::from_str(env, s)
    }

    #[test]
    fn register_and_lookup() {
        let (env, client, _factory) = setup();
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &token, &dist, &gov);

        assert!(client.is_registered(&id(&env, "coop-1")));
        assert_eq!(client.count(), 1);
        assert_eq!(client.token_of(&id(&env, "coop-1")), Some(token.clone()));
        assert_eq!(client.distribution_of(&id(&env, "coop-1")), Some(dist.clone()));
        assert_eq!(client.governance_of(&id(&env, "coop-1")), Some(gov.clone()));
        let rec = client.get(&id(&env, "coop-1")).unwrap();
        assert_eq!(rec.token, token);
        assert_eq!(rec.distribution, dist);
        assert_eq!(rec.governance, gov);
    }

    #[test]
    #[should_panic(expected = "cooperative already registered")]
    fn rejects_duplicate_without_overwrite() {
        let (env, client, _factory) = setup();
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &token, &dist, &gov);

        let other = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &other, &other, &other);
    }

    #[test]
    fn duplicate_does_not_overwrite_existing_entry() {
        let (env, client, _factory) = setup();
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &token, &dist, &gov);

        let other = Address::generate(&env);
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            client.register(&id(&env, "coop-1"), &other, &other, &other);
        }));
        assert!(res.is_err());
        assert_eq!(client.token_of(&id(&env, "coop-1")), Some(token));
        assert_eq!(client.count(), 1);
    }

    #[test]
    #[should_panic]
    fn unauthorized_caller_is_rejected() {
        let env = Env::default();
        let contract_id = env.register_contract(None, CooperativeRegistry);
        let client = CooperativeRegistryClient::new(&env, &contract_id);
        let factory = Address::generate(&env);
        client.initialize(&factory);

        // No auth mocked: factory.require_auth() must fail closed.
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &token, &dist, &gov);
    }

    #[test]
    #[should_panic(expected = "registry already initialized")]
    fn initialize_is_one_time() {
        let (env, client, _factory) = setup();
        let other = Address::generate(&env);
        client.initialize(&other);
    }

    #[test]
    fn emits_versioned_registration_event() {
        let (env, client, _factory) = setup();
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        client.register(&id(&env, "coop-1"), &token, &dist, &gov);

        let events = env.events().all();
        let last = events.last().unwrap();
        let expected_topics: soroban_sdk::Vec<soroban_sdk::Val> = vec![
            &env,
            Symbol::new(&env, "cooperative_registered").into_val(&env),
            REGISTRY_EVENT_VERSION.into_val(&env),
        ];
        assert_eq!(last.1, expected_topics);
        let payload: RegistrationEvent = last.2.into_val(&env);
        assert_eq!(payload.version, REGISTRY_EVENT_VERSION);
        assert_eq!(payload.cooperative_id, id(&env, "coop-1"));
        assert_eq!(payload.token, token);
        assert_eq!(payload.distribution, dist);
        assert_eq!(payload.governance, gov);
    }

    #[test]
    fn list_is_bounded_and_paginates() {
        let (env, client, _factory) = setup();
        let token = Address::generate(&env);
        let dist = Address::generate(&env);
        let gov = Address::generate(&env);
        for i in 0..60u32 {
            let cid = String::from_str(&env, &format!("coop-{}", i));
            client.register(&cid, &token, &dist, &gov);
        }
        assert_eq!(client.count(), 60);

        // limit is capped at MAX_LIMIT (50)
        let page = client.list(&0, &1000);
        assert_eq!(page.len(), 50);
        assert_eq!(page.get(0).unwrap(), id(&env, "coop-0"));

        // second page returns remaining entries
        let page2 = client.list(&50, &1000);
        assert_eq!(page2.len(), 10);
        assert_eq!(page2.get(0).unwrap(), id(&env, "coop-50"));

        // out-of-range start returns empty
        assert_eq!(client.list(&60, &10).len(), 0);
    }

    #[test]
    fn lookup_missing_returns_none() {
        let (env, client, _factory) = setup();
        assert!(!client.is_registered(&id(&env, "missing")));
        assert!(client.get(&id(&env, "missing")).is_none());
        assert!(client.token_of(&id(&env, "missing")).is_none());
    }
}
