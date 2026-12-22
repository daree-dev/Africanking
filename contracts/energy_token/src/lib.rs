#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, String, Symbol, Vec};

/// Storage keys for the energy token contract.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    Paused,
    PauseReason,
    PausedBy,
    TotalSupply,
    Balance(Address),
    Allowance(Address, Address),
    DistributionContract,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    NotAuthorized = 1,
    AlreadyPaused = 2,
    NotPaused = 3,
    InvalidAmount = 4,
    InsufficientBalance = 5,
    InsufficientAllowance = 6,
    InvalidRecipient = 7,
    InvalidAdmin = 8,
    DistributionNotSet = 9,
    DistributionPaused = 10,
}

/// Pause-state event emitted on every pause/unpause transition.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseStateEvent {
    pub paused: bool,
    pub actor: Address,
    pub reason: String,
}

#[contract]
pub struct EnergyTokenContract;

#[contractimpl]
impl EnergyTokenContract {
    /// Initialize the contract with an admin and zero supply.
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::InvalidAdmin);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::TotalSupply, &0i128);
        Ok(())
    }

    /// Returns the current admin address.
    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Returns whether the contract is currently paused.
    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
    }

    /// Returns the reason recorded for the current pause, if any.
    pub fn pause_reason(env: Env) -> String {
        env.storage()
            .instance()
            .get(&DataKey::PauseReason)
            .unwrap_or_else(|| String::from_str(&env, ""))
    }

    /// Returns the address that last changed the pause state.
    pub fn paused_by(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PausedBy)
    }

    /// Returns the total supply. Read-only and available while paused.
    pub fn total_supply(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::TotalSupply).unwrap_or(0)
    }

    /// Returns the balance of an account. Read-only and available while paused.
    pub fn balance(env: Env, account: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(account))
            .unwrap_or(0)
    }

    /// Returns the allowance granted by owner to spender. Read-only and available while paused.
    pub fn allowance(env: Env, owner: Address, spender: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Allowance(owner, spender))
            .unwrap_or(0)
    }

    /// Returns the linked distribution contract, if configured.
    pub fn distribution_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::DistributionContract)
    }

    /// Link the distribution contract. Admin-only; allowed while paused so recovery can be coordinated.
    pub fn set_distribution_contract(env: Env, distribution: Address) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::DistributionContract, &distribution);
        Ok(())
    }

    /// Pause all state-changing token operations. Admin-only and fail-closed.
    pub fn pause(env: Env, actor: Address, reason: String) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        if actor != admin {
            return Err(Error::NotAuthorized);
        }
        actor.require_auth();
        if Self::is_paused(env.clone()) {
            return Err(Error::AlreadyPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &true);
        env.storage().instance().set(&DataKey::PauseReason, &reason);
        env.storage().instance().set(&DataKey::PausedBy, &actor);
        env.events().publish(
            (symbol_short!("pause"), symbol_short!("state")),
            PauseStateEvent {
                paused: true,
                actor,
                reason,
            },
        );
        Ok(())
    }

    /// Unpause the contract. Admin-only and fail-closed.
    pub fn unpause(env: Env, actor: Address) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        if actor != admin {
            return Err(Error::NotAuthorized);
        }
        actor.require_auth();
        if !Self::is_paused(env.clone()) {
            return Err(Error::NotPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage()
            .instance()
            .set(&DataKey::PauseReason, &String::from_str(&env, ""));
        env.storage().instance().set(&DataKey::PausedBy, &actor);
        env.events().publish(
            (symbol_short!("pause"), symbol_short!("state")),
            PauseStateEvent {
                paused: false,
                actor,
                reason: String::from_str(&env, ""),
            },
        );
        Ok(())
    }

    /// Mint tokens to a cooperative member. Paused while the contract is paused.
    pub fn mint(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        Self::require_not_paused(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let admin = Self::admin(env.clone());
        admin.require_auth();
        let current = Self::balance(env.clone(), to.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Balance(to), &(current + amount));
        let supply = Self::total_supply(env.clone());
        env.storage()
            .instance()
            .set(&DataKey::TotalSupply, &(supply + amount));
        Ok(())
    }

    /// Transfer tokens between accounts. Paused while the contract is paused.
    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) -> Result<(), Error> {
        Self::require_not_paused(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if from == to {
            return Err(Error::InvalidRecipient);
        }
        from.require_auth();
        let from_balance = Self::balance(env.clone(), from.clone());
        if from_balance < amount {
            return Err(Error::InsufficientBalance);
        }
        let to_balance = Self::balance(env.clone(), to.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Balance(from), &(from_balance - amount));
        env.storage()
            .persistent()
            .set(&DataKey::Balance(to), &(to_balance + amount));
        Ok(())
    }

    /// Approve a spender. Paused while the contract is paused.
    pub fn approve(env: Env, owner: Address, spender: Address, amount: i128) -> Result<(), Error> {
        Self::require_not_paused(&env)?;
        if amount < 0 {
            return Err(Error::InvalidAmount);
        }
        owner.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Allowance(owner, spender), &amount);
        Ok(())
    }

    /// Transfer tokens on behalf of an owner using an allowance. Paused while the contract is paused.
    pub fn transfer_from(
        env: Env,
        spender: Address,
        from: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), Error> {
        Self::require_not_paused(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if from == to {
            return Err(Error::InvalidRecipient);
        }
        spender.require_auth();
        let allowed = Self::allowance(env.clone(), from.clone(), spender.clone());
        if allowed < amount {
            return Err(Error::InsufficientAllowance);
        }
        let from_balance = Self::balance(env.clone(), from.clone());
        if from_balance < amount {
            return Err(Error::InsufficientBalance);
        }
        let to_balance = Self::balance(env.clone(), to.clone());
        env.storage()
            .persistent()
            .set(&DataKey::Allowance(from.clone(), spender), &(allowed - amount));
        env.storage()
            .persistent()
            .set(&DataKey::Balance(from), &(from_balance - amount));
        env.storage()
            .persistent()
            .set(&DataKey::Balance(to), &(to_balance + amount));
        Ok(())
    }

    /// Burn tokens from an account. Paused while the contract is paused.
    pub fn burn(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        Self::require_not_paused(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        let balance = Self::balance(env.clone(), from.clone());
        if balance < amount {
            return Err(Error::InsufficientBalance);
        }
        env.storage()
            .persistent()
            .set(&DataKey::Balance(from), &(balance - amount));
        let supply = Self::total_supply(env.clone());
        env.storage()
            .instance()
            .set(&DataKey::TotalSupply, &(supply - amount));
        Ok(())
    }

    /// Internal guard used by every state-changing token operation.
    fn require_not_paused(env: &Env) -> Result<(), Error> {
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::NotPaused);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::Env;

    fn setup() -> (Env, EnergyTokenContractClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, EnergyTokenContract);
        let client = EnergyTokenContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin)
    }

    #[test]
    fn pause_blocks_all_mutations_and_views_remain_available() {
        let (env, client, admin) = setup();
        let member = Address::generate(&env);
        let other = Address::generate(&env);

        client.mint(&member, &100);
        client.approve(&member, &other, &50);

        let reason = String::from_str(&env, "incident-42");
        client.pause(&admin, &reason);
        assert!(client.is_paused());
        assert_eq!(client.pause_reason(), reason);
        assert_eq!(client.paused_by(), Some(admin.clone()));

        // Views remain available while paused.
        assert_eq!(client.total_supply(), 100);
        assert_eq!(client.balance(&member), 100);
        assert_eq!(client.allowance(&member, &other), 50);

        // Every protected mutation fails while paused.
        assert_eq!(client.try_mint(&member, &10), Err(Ok(Error::NotPaused)));
        assert_eq!(
            client.try_transfer(&member, &other, &10),
            Err(Ok(Error::NotPaused))
        );
        assert_eq!(
            client.try_approve(&member, &other, &10),
            Err(Ok(Error::NotPaused))
        );
        assert_eq!(
            client.try_transfer_from(&other, &member, &other, &10),
            Err(Ok(Error::NotPaused))
        );
        assert_eq!(client.try_burn(&member, &10), Err(Ok(Error::NotPaused)));
    }

    #[test]
    fn unauthorized_pause_and_unpause_are_rejected() {
        let (env, client, admin) = setup();
        let attacker = Address::generate(&env);
        let reason = String::from_str(&env, "unauthorized");

        assert_eq!(
            client.try_pause(&attacker, &reason),
            Err(Ok(Error::NotAuthorized))
        );
        assert!(!client.is_paused());

        client.pause(&admin, &reason);
        assert_eq!(client.try_unpause(&attacker), Err(Ok(Error::NotAuthorized)));
        assert!(client.is_paused());
    }

    #[test]
    fn pause_and_unpause_are_idempotent_guarded() {
        let (env, client, admin) = setup();
        let reason = String::from_str(&env, "maintenance");

        assert_eq!(client.try_unpause(&admin), Err(Ok(Error::NotPaused)));
        client.pause(&admin, &reason);
        assert_eq!(
            client.try_pause(&admin, &reason),
            Err(Ok(Error::AlreadyPaused))
        );
    }

    #[test]
    fn complete_resume_flow_restores_mutations() {
        let (env, client, admin) = setup();
        let member = Address::generate(&env);
        let other = Address::generate(&env);

        client.mint(&member, &100);
        let reason = String::from_str(&env, "upgrade");
        client.pause(&admin, &reason);
        assert!(client.is_paused());

        client.unpause(&admin);
        assert!(!client.is_paused());
        assert_eq!(client.pause_reason(), String::from_str(&env, ""));

        // Mutations work again after resume.
        client.mint(&member, &25);
        client.transfer(&member, &other, &10);
        client.approve(&member, &other, &5);
        client.transfer_from(&other, &member, &other, &5);
        client.burn(&member, &5);

        assert_eq!(client.balance(&member), 105);
        assert_eq!(client.balance(&other), 15);
        assert_eq!(client.total_supply(), 120);
    }
}
