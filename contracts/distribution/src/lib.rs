#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Vec};

/// Storage keys for the distribution contract.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Paused,
    /// Linked energy token contract address (optional cooperative link).
    EnergyToken,
    /// Members eligible to receive generation credits.
    Members,
    /// Accumulated credits per member.
    Credits(Address),
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum DistributionError {
    NotAuthorized = 1,
    Paused = 2,
    NotPaused = 3,
    AlreadyInitialized = 4,
    NotInitialized = 5,
    InvalidInput = 6,
}

#[contract]
pub struct DistributionContract;

#[contractimpl]
impl DistributionContract {
    /// Initialize the contract with an admin and optional linked energy token.
    ///
    /// # Authorization
    /// `admin` must authorize initialization. Only the admin may pause/unpause.
    pub fn initialize(env: Env, admin: Address, energy_token: Option<Address>) -> Result<(), DistributionError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(DistributionError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        if let Some(token) = energy_token {
            env.storage().instance().set(&DataKey::EnergyToken, &token);
        }
        env.storage().instance().set(&DataKey::Members, &Vec::<Address>::new(&env));
        Ok(())
    }

    /// Pause all state-changing distribution operations.
    ///
    /// # Authorization
    /// Only the configured admin may pause. Emits `paused` event.
    pub fn pause(env: Env) -> Result<(), DistributionError> {
        let admin = Self::admin(&env)?;
        admin.require_auth();
        if Self::is_paused(&env) {
            return Err(DistributionError::Paused);
        }
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events().publish((symbol_short!("paused"),), admin);
        Ok(())
    }

    /// Resume state-changing distribution operations.
    ///
    /// # Authorization
    /// Only the configured admin may unpause. Emits `unpaused` event.
    pub fn unpause(env: Env) -> Result<(), DistributionError> {
        let admin = Self::admin(&env)?;
        admin.require_auth();
        if !Self::is_paused(&env) {
            return Err(DistributionError::NotPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events().publish((symbol_short!("unpaused"),), admin);
        Ok(())
    }

    /// Register a cooperative member. Paused while contract is paused.
    pub fn add_member(env: Env, member: Address) -> Result<(), DistributionError> {
        Self::require_not_paused(&env)?;
        let admin = Self::admin(&env)?;
        admin.require_auth();
        let mut members: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Members)
            .unwrap_or_else(|| Vec::new(&env));
        if members.contains(&member) {
            return Err(DistributionError::InvalidInput);
        }
        members.push_back(member.clone());
        env.storage().instance().set(&DataKey::Members, &members);
        env.events().publish((symbol_short!("member"), symbol_short!("added")), member);
        Ok(())
    }

    /// Assign generation credits to a cooperative member. Paused while contract is paused.
    pub fn assign_credits(env: Env, member: Address, amount: i128) -> Result<(), DistributionError> {
        Self::require_not_paused(&env)?;
        let admin = Self::admin(&env)?;
        admin.require_auth();
        if amount <= 0 {
            return Err(DistributionError::InvalidInput);
        }
        let members: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Members)
            .unwrap_or_else(|| Vec::new(&env));
        if !members.contains(&member) {
            return Err(DistributionError::InvalidInput);
        }
        let key = DataKey::Credits(member.clone());
        let current: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(current + amount));
        env.events().publish((symbol_short!("credits"), symbol_short!("assigned")), (member, amount));
        Ok(())
    }

    /// Read-only: returns whether the contract is paused. Available while paused.
    pub fn is_paused(env: &Env) -> bool {
        env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
    }

    /// Read-only: returns the configured admin. Available while paused.
    pub fn admin(env: &Env) -> Result<Address, DistributionError> {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(DistributionError::NotInitialized)
    }

    /// Read-only: returns the linked energy token address, if any. Available while paused.
    pub fn energy_token(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::EnergyToken)
    }

    /// Read-only: returns registered members. Available while paused.
    pub fn members(env: &Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Members)
            .unwrap_or_else(|| Vec::new(env))
    }

    /// Read-only: returns accumulated credits for a member. Available while paused.
    pub fn credits(env: &Env, member: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Credits(member))
            .unwrap_or(0)
    }

    fn require_not_paused(env: &Env) -> Result<(), DistributionError> {
        if Self::is_paused(env) {
            return Err(DistributionError::Paused);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;

    fn setup() -> (Env, DistributionContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, DistributionContract);
        let client = DistributionContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin, &None);
        (env, client, admin)
    }

    #[test]
    fn pause_blocks_mutations_and_views_remain_available() {
        let (env, client, _admin) = setup();
        let member = Address::generate(&env);
        client.add_member(&member);

        client.pause();
        assert!(client.is_paused());

        // Protected mutations fail while paused.
        assert_eq!(client.try_add_member(&Address::generate(&env)), Err(Ok(DistributionError::Paused)));
        assert_eq!(client.try_assign_credits(&member, &10), Err(Ok(DistributionError::Paused)));

        // Read-only views remain available.
        assert_eq!(client.members().len(), 1);
        assert_eq!(client.credits(&member), 0);
        assert!(client.admin().is_ok());
    }

    #[test]
    fn unpause_restores_mutations() {
        let (env, client, _admin) = setup();
        let member = Address::generate(&env);
        client.add_member(&member);
        client.pause();
        client.unpause();
        assert!(!client.is_paused());
        client.assign_credits(&member, &25);
        assert_eq!(client.credits(&member), 25);
    }

    #[test]
    fn double_pause_and_double_unpause_rejected() {
        let (_env, client, _admin) = setup();
        client.pause();
        assert_eq!(client.try_pause(), Err(Ok(DistributionError::Paused)));
        client.unpause();
        assert_eq!(client.try_unpause(), Err(Ok(DistributionError::NotPaused)));
    }

    #[test]
    fn unauthorized_pause_rejected() {
        let env = Env::default();
        let contract_id = env.register_contract(None, DistributionContract);
        let client = DistributionContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        env.mock_all_auths();
        client.initialize(&admin, &None);
        // Without mocked auth, pause must fail authorization.
        env.set_auths(&[]);
        assert!(client.try_pause().is_err());
    }
}
