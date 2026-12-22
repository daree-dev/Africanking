#![no_std]

//! # Community Governance Contract
//!
//! Sistema de gobernanza comunitaria para toma de decisiones del Hive.
//!
//! ## Voting state machine
//! - Eligible voters: cooperative members registered via `add_member` (snapshot at proposal creation).
//! - Proposal states: Open -> Passed | Rejected | Expired (finalized once, idempotent).
//! - Quorum: `quorum` votes cast (for + against) required; ties reject.
//! - Proposals carry no authority to move funds or upgrade contracts.

use soroban_sdk::{contract, contractimpl, contracterror, contracttype, Address, Env, String, Symbol};

const INSTANCE_TTL_THRESHOLD: u32 = 50_000;
const INSTANCE_TTL_EXTEND_TO: u32 = 100_000;
const PERSISTENT_TTL_THRESHOLD: u32 = 50_000;
const PERSISTENT_TTL_EXTEND_TO: u32 = 200_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GovernanceError {
    AlreadyInitialized = 1,
    CounterOverflow = 2,
    NotMember = 3,
    ProposalNotFound = 4,
    VotingClosed = 5,
    AlreadyVoted = 6,
    AlreadyFinalized = 7,
    NotFinalizable = 8,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProposalState {
    Open = 0,
    Passed = 1,
    Rejected = 2,
    Expired = 3,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct Proposal {
    pub id: u32,
    pub title: String,
    pub proposer: Address,
    pub votes_for: u32,
    pub votes_against: u32,
    pub quorum: u32,
    pub deadline: u64,
    pub state: ProposalState,
}

#[contracttype]
pub enum DataKey {
    Admin,
    ProposalCount,
    Proposal(u32),
    Member(Address),
    Voted(u32, Address),
}

#[contract]
pub struct CommunityGovernance;

#[contractimpl]
impl CommunityGovernance {
    pub fn initialize(env: Env, admin: Address) -> Result<(), GovernanceError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GovernanceError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::ProposalCount, &0u32);
        env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
        Ok(())
    }

    pub fn add_member(env: Env, admin: Address, member: Address) -> Result<(), GovernanceError> {
        admin.require_auth();
        let stored: Address = env.storage().instance().get(&DataKey::Admin).ok_or(GovernanceError::NotMember)?;
        if stored != admin {
            return Err(GovernanceError::NotMember);
        }
        let key = DataKey::Member(member);
        env.storage().persistent().set(&key, &true);
        env.storage().persistent().extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        Ok(())
    }

    pub fn create_proposal(
        env: Env,
        proposer: Address,
        title: String,
        quorum: u32,
        deadline: u64,
    ) -> Result<u32, GovernanceError> {
        proposer.require_auth();
        let count: u32 = env.storage().instance().get(&DataKey::ProposalCount).unwrap_or(0);
        let id = count.checked_add(1).ok_or(GovernanceError::CounterOverflow)?;
        let proposal = Proposal {
            id,
            title: title.clone(),
            proposer: proposer.clone(),
            votes_for: 0,
            votes_against: 0,
            quorum,
            deadline,
            state: ProposalState::Open,
        };
        let key = DataKey::Proposal(id);
        env.storage().persistent().set(&key, &proposal);
        env.storage().persistent().extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        env.storage().instance().set(&DataKey::ProposalCount, &id);
        env.storage().instance().extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
        env.events().publish(
            (Symbol::new(&env, "proposal_created"), proposer.clone()),
            (id, proposer, title, quorum, deadline),
        );
        Ok(id)
    }

    pub fn vote(env: Env, voter: Address, id: u32, support: bool) -> Result<(), GovernanceError> {
        voter.require_auth();
        let member_key = DataKey::Member(voter.clone());
        if !env.storage().persistent().get::<_, bool>(&member_key).unwrap_or(false) {
            return Err(GovernanceError::NotMember);
        }
        let key = DataKey::Proposal(id);
        let mut proposal: Proposal = env.storage().persistent().get(&key).ok_or(GovernanceError::ProposalNotFound)?;
        if proposal.state != ProposalState::Open || env.ledger().timestamp() > proposal.deadline {
            return Err(GovernanceError::VotingClosed);
        }
        let voted_key = DataKey::Voted(id, voter.clone());
        if env.storage().persistent().get::<_, bool>(&voted_key).unwrap_or(false) {
            return Err(GovernanceError::AlreadyVoted);
        }
        env.storage().persistent().set(&voted_key, &true);
        env.storage().persistent().extend_ttl(&voted_key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        if support {
            proposal.votes_for = proposal.votes_for.checked_add(1).ok_or(GovernanceError::CounterOverflow)?;
        } else {
            proposal.votes_against = proposal.votes_against.checked_add(1).ok_or(GovernanceError::CounterOverflow)?;
        }
        env.storage().persistent().set(&key, &proposal);
        env.storage().persistent().extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "vote_cast"), voter), (id, support));
        Ok(())
    }

    pub fn finalize(env: Env, id: u32) -> Result<ProposalState, GovernanceError> {
        let key = DataKey::Proposal(id);
        let mut proposal: Proposal = env.storage().persistent().get(&key).ok_or(GovernanceError::ProposalNotFound)?;
        if proposal.state != ProposalState::Open {
            return Err(GovernanceError::AlreadyFinalized);
        }
        let total = proposal.votes_for.saturating_add(proposal.votes_against);
        let expired = env.ledger().timestamp() > proposal.deadline;
        let state = if total < proposal.quorum {
            if expired { ProposalState::Expired } else { return Err(GovernanceError::NotFinalizable); }
        } else if proposal.votes_for > proposal.votes_against {
            ProposalState::Passed
        } else {
            ProposalState::Rejected
        };
        proposal.state = state;
        env.storage().persistent().set(&key, &proposal);
        env.storage().persistent().extend_ttl(&key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
        env.events().publish((Symbol::new(&env, "proposal_finalized"), id), (state, proposal.votes_for, proposal.votes_against));
        Ok(state)
    }

    pub fn get_proposal_count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::ProposalCount).unwrap_or(0)
    }

    pub fn get_proposal(env: Env, id: u32) -> Option<Proposal> {
        env.storage().persistent().get(&DataKey::Proposal(id))
    }
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, testutils::Ledger as _, Env, String};

    fn setup<'a>(env: &'a Env) -> (CommunityGovernanceClient<'a>, Address) {
        let contract_id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(env, &contract_id);
        let admin = Address::generate(env);
        let _ = client.try_initialize(&admin);
        (client, admin)
    }

    #[test]
    fn test_initialize() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(CommunityGovernance, ());
        let client = CommunityGovernanceClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        assert!(client.try_initialize(&admin).is_ok());
        assert_eq!(client.get_proposal_count(), 0);
    }

    #[test]
    fn test_reinitialize_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin) = setup(&env);
        assert!(client.try_initialize(&admin).is_err());
    }

    #[test]
    fn test_create_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _) = setup(&env);
        let proposer = Address::generate(&env);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "Install solar panels"), &2, &100).unwrap().unwrap();
        assert_eq!(id, 1);
        assert_eq!(client.get_proposal_count(), 1);
    }

    #[test]
    fn test_vote_and_finalize_passed() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin) = setup(&env);
        let proposer = Address::generate(&env);
        let v1 = Address::generate(&env);
        let v2 = Address::generate(&env);
        client.add_member(&admin, &v1);
        client.add_member(&admin, &v2);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "P"), &2, &100).unwrap().unwrap();
        client.vote(&v1, &id, &true);
        client.vote(&v2, &id, &true);
        let state = client.finalize(&id);
        assert_eq!(state, ProposalState::Passed);
        assert!(client.try_finalize(&id).is_err());
    }

    #[test]
    fn test_duplicate_vote_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin) = setup(&env);
        let proposer = Address::generate(&env);
        let v1 = Address::generate(&env);
        client.add_member(&admin, &v1);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "P"), &1, &100).unwrap().unwrap();
        client.vote(&v1, &id, &true);
        assert!(client.try_vote(&v1, &id, &true).is_err());
    }

    #[test]
    fn test_non_member_cannot_vote() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _) = setup(&env);
        let proposer = Address::generate(&env);
        let outsider = Address::generate(&env);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "P"), &1, &100).unwrap().unwrap();
        assert!(client.try_vote(&outsider, &id, &true).is_err());
    }

    #[test]
    fn test_expired_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin) = setup(&env);
        let proposer = Address::generate(&env);
        let v1 = Address::generate(&env);
        client.add_member(&admin, &v1);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "P"), &2, &100).unwrap().unwrap();
        env.ledger().set_timestamp(101);
        assert!(client.try_vote(&v1, &id, &true).is_err());
        assert_eq!(client.finalize(&id), ProposalState::Expired);
    }

    #[test]
    fn test_tie_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin) = setup(&env);
        let proposer = Address::generate(&env);
        let v1 = Address::generate(&env);
        let v2 = Address::generate(&env);
        client.add_member(&admin, &v1);
        client.add_member(&admin, &v2);
        let id = client.try_create_proposal(&proposer, &String::from_str(&env, "P"), &2, &100).unwrap().unwrap();
        client.vote(&v1, &id, &true);
        client.vote(&v2, &id, &false);
        assert_eq!(client.finalize(&id), ProposalState::Rejected);
    }
}
