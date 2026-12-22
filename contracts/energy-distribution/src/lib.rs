#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Symbol};

/// Version tag for the evidence reference format. Bump only when the
/// preimage layout or hash algorithm changes; old references remain
/// verifiable by their recorded version.
pub const EVIDENCE_REF_VERSION: u32 = 1;

/// Domain separator mixed into the evidence hash preimage so references
/// cannot be replayed across contracts or protocols.
const EVIDENCE_DOMAIN: &[u8] = b"coop-gen-evidence-v1";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Unauthorized = 3,
    InvalidPeriod = 4,
    InvalidAmount = 5,
    DuplicateOperation = 6,
    InvalidEvidenceRef = 7,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GenerationEvent {
    pub cooperative: Address,
    pub period: u64,
    pub operation_id: BytesN<32>,
    pub amount: i128,
    /// Privacy-reviewed, non-identifying evidence reference. Contains only a
    /// hash of off-chain evidence plus format version; never personal data.
    pub evidence_ref: BytesN<32>,
    pub evidence_version: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DataKey {
    pub cooperative: Address,
    pub period: u64,
    pub operation_id: BytesN<32>,
}

#[contract]
pub struct EnergyDistribution;

#[contractimpl]
impl EnergyDistribution {
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&Symbol::new(&env, "config")) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage()
            .instance()
            .set(&Symbol::new(&env, "config"), &Config { admin });
        Ok(())
    }

    /// Record a generation credit assigned to a cooperative member.
    ///
    /// `evidence_ref` must be produced off-chain via `compute_evidence_ref`
    /// (or an equivalent implementation of the documented preimage) and must
    /// never contain names, emails, raw meter payloads, or personal IDs.
    pub fn record_generation(
        env: Env,
        cooperative: Address,
        period: u64,
        operation_id: BytesN<32>,
        amount: i128,
        evidence_ref: BytesN<32>,
        evidence_version: u32,
    ) -> Result<GenerationEvent, Error> {
        let config: Config = env
            .storage()
            .instance()
            .get(&Symbol::new(&env, "config"))
            .ok_or(Error::NotInitialized)?;
        config.admin.require_auth();

        if period == 0 {
            return Err(Error::InvalidPeriod);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if evidence_version != EVIDENCE_REF_VERSION {
            return Err(Error::InvalidEvidenceRef);
        }

        let key = DataKey {
            cooperative: cooperative.clone(),
            period,
            operation_id: operation_id.clone(),
        };
        if env.storage().persistent().has(&key) {
            return Err(Error::DuplicateOperation);
        }

        let event = GenerationEvent {
            cooperative,
            period,
            operation_id,
            amount,
            evidence_ref,
            evidence_version,
        };
        env.storage().persistent().set(&key, &event);
        env.events()
            .publish((Symbol::new(&env, "generation"),), &event);
        Ok(event)
    }

    pub fn get_generation(
        env: Env,
        cooperative: Address,
        period: u64,
        operation_id: BytesN<32>,
    ) -> Option<GenerationEvent> {
        let key = DataKey {
            cooperative,
            period,
            operation_id,
        };
        env.storage().persistent().get(&key)
    }
}

/// Compute the canonical evidence reference hash.
///
/// Preimage layout (all big-endian):
///   EVIDENCE_DOMAIN || version(u32) || cooperative(32) || period(u64) || operation_id(32) || evidence_digest(32)
///
/// `evidence_digest` is a hash of the reviewed off-chain evidence document.
/// The reference binds the evidence to a cooperative, period, and operation
/// ID without exposing any personal data on-chain.
pub fn compute_evidence_ref(
    env: &Env,
    cooperative: &Address,
    period: u64,
    operation_id: &BytesN<32>,
    evidence_digest: &BytesN<32>,
) -> BytesN<32> {
    let mut preimage = soroban_sdk::Bytes::new(env);
    preimage.extend_from_slice(EVIDENCE_DOMAIN);
    preimage.extend_from_slice(&EVIDENCE_REF_VERSION.to_be_bytes());
    preimage.extend_from_slice(&cooperative.to_string().into_bytes());
    preimage.extend_from_slice(&period.to_be_bytes());
    preimage.extend_from_slice(&operation_id.to_array());
    preimage.extend_from_slice(&evidence_digest.to_array());
    env.crypto().sha256(&preimage).into()
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;
    use soroban_sdk::BytesN;

    fn setup() -> (Env, EnergyDistributionClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register_contract(None, EnergyDistribution);
        let client = EnergyDistributionClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        client.initialize(&admin);
        (env, client, admin)
    }

    #[test]
    fn records_generation_with_evidence_ref() {
        let (env, client, _admin) = setup();
        let coop = Address::generate(&env);
        let op = BytesN::from_array(&env, &[1u8; 32]);
        let digest = BytesN::from_array(&env, &[2u8; 32]);
        let evidence_ref = compute_evidence_ref(&env, &coop, 202401, &op, &digest);

        let event = client.record_generation(
            &coop,
            &202401,
            &op,
            &1000,
            &evidence_ref,
            &EVIDENCE_REF_VERSION,
        );
        assert_eq!(event.cooperative, coop);
        assert_eq!(event.period, 202401);
        assert_eq!(event.operation_id, op);
        assert_eq!(event.evidence_ref, evidence_ref);
        assert_eq!(event.evidence_version, EVIDENCE_REF_VERSION);
    }

    #[test]
    fn rejects_duplicate_operation() {
        let (env, client, _admin) = setup();
        let coop = Address::generate(&env);
        let op = BytesN::from_array(&env, &[3u8; 32]);
        let digest = BytesN::from_array(&env, &[4u8; 32]);
        let evidence_ref = compute_evidence_ref(&env, &coop, 202402, &op, &digest);

        client.record_generation(&coop, &202402, &op, &500, &evidence_ref, &EVIDENCE_REF_VERSION);
        let res = client.try_record_generation(
            &coop,
            &202402,
            &op,
            &500,
            &evidence_ref,
            &EVIDENCE_REF_VERSION,
        );
        assert_eq!(res, Err(Ok(Error::DuplicateOperation)));
    }

    #[test]
    fn rejects_invalid_inputs() {
        let (env, client, _admin) = setup();
        let coop = Address::generate(&env);
        let op = BytesN::from_array(&env, &[5u8; 32]);
        let digest = BytesN::from_array(&env, &[6u8; 32]);
        let evidence_ref = compute_evidence_ref(&env, &coop, 202403, &op, &digest);

        assert_eq!(
            client.try_record_generation(&coop, &0, &op, &100, &evidence_ref, &EVIDENCE_REF_VERSION),
            Err(Ok(Error::InvalidPeriod))
        );
        assert_eq!(
            client.try_record_generation(&coop, &202403, &op, &0, &evidence_ref, &EVIDENCE_REF_VERSION),
            Err(Ok(Error::InvalidAmount))
        );
        assert_eq!(
            client.try_record_generation(&coop, &202403, &op, &100, &evidence_ref, &99),
            Err(Ok(Error::InvalidEvidenceRef))
        );
    }

    #[test]
    fn evidence_ref_binds_cooperative_period_and_operation() {
        let env = Env::default();
        let coop_a = Address::generate(&env);
        let coop_b = Address::generate(&env);
        let op = BytesN::from_array(&env, &[7u8; 32]);
        let digest = BytesN::from_array(&env, &[8u8; 32]);

        let base = compute_evidence_ref(&env, &coop_a, 202404, &op, &digest);
        assert_ne!(base, compute_evidence_ref(&env, &coop_b, 202404, &op, &digest));
        assert_ne!(base, compute_evidence_ref(&env, &coop_a, 202405, &op, &digest));
        let other_op = BytesN::from_array(&env, &[9u8; 32]);
        assert_ne!(base, compute_evidence_ref(&env, &coop_a, 202404, &other_op, &digest));
    }
}
