use soroban_sdk::{contracttype, Address, Env, Vec};

/// Bounded, upgrade-compatible representation of a participation share schedule.
///
/// Each version is immutable once written. A new version is appended with an
/// `effective_at` ledger sequence; generation records capture the version that
/// was active when they were recorded, so later share updates can never change
/// already recorded allocation outcomes.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShareVersion {
    pub version: u32,
    pub effective_at: u64,
    pub shares: Vec<MemberShare>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MemberShare {
    pub member: Address,
    pub basis_points: u32,
}

/// Hard cap on the number of retained share versions to keep state bounded.
pub const MAX_SHARE_VERSIONS: u32 = 64;

/// Hard cap on the number of members in a single share version.
pub const MAX_SHARE_MEMBERS: u32 = 128;

/// Total basis points that a share schedule must sum to (100%).
pub const TOTAL_BASIS_POINTS: u32 = 10_000;

const SHARE_VERSIONS_KEY: &str = "share_versions";
const GENERATION_VERSION_KEY: &str = "gen_version";

/// Returns all recorded share versions in ascending version order.
pub fn get_share_versions(env: &Env) -> Vec<ShareVersion> {
    env.storage()
        .persistent()
        .get(&SHARE_VERSIONS_KEY)
        .unwrap_or_else(|| Vec::new(env))
}

/// Appends a new share version with the given effective ledger sequence.
///
/// Fails closed if the schedule is empty, exceeds `MAX_SHARE_MEMBERS`, does not
/// sum to `TOTAL_BASIS_POINTS`, or would exceed `MAX_SHARE_VERSIONS`.
pub fn append_share_version(
    env: &Env,
    effective_at: u64,
    shares: Vec<MemberShare>,
) -> ShareVersion {
    let mut versions = get_share_versions(env);
    let next_version = versions.len() + 1;
    assert!(next_version <= MAX_SHARE_VERSIONS, "share version cap exceeded");
    assert!(!shares.is_empty(), "empty share schedule");
    assert!(shares.len() <= MAX_SHARE_MEMBERS, "share member cap exceeded");

    let mut total: u32 = 0;
    for share in shares.iter() {
        total = total
            .checked_add(share.basis_points)
            .expect("basis points overflow");
    }
    assert!(total == TOTAL_BASIS_POINTS, "shares must sum to 10000 bps");

    if let Some(prev) = versions.last() {
        assert!(
            effective_at >= prev.effective_at,
            "effective_at must be monotonic"
        );
    }

    let version = ShareVersion {
        version: next_version,
        effective_at,
        shares,
    };
    versions.push_back(version.clone());
    env.storage().persistent().set(&SHARE_VERSIONS_KEY, &versions);
    version
}

/// Resolves the share version active at the given ledger sequence.
///
/// Returns `None` if no version has become effective yet.
pub fn active_share_version(env: &Env, ledger: u64) -> Option<ShareVersion> {
    let versions = get_share_versions(env);
    let mut active: Option<ShareVersion> = None;
    for version in versions.iter() {
        if version.effective_at <= ledger {
            active = Some(version);
        } else {
            break;
        }
    }
    active
}

/// Records the share version used by a generation record so historical
/// allocation outcomes remain provable after later share updates.
pub fn record_generation_version(env: &Env, generation_id: u64, version: u32) {
    let key = (GENERATION_VERSION_KEY, generation_id);
    env.storage().persistent().set(&key, &version);
}

/// Returns the share version used by a generation record, if recorded.
pub fn get_generation_version(env: &Env, generation_id: u64) -> Option<u32> {
    let key = (GENERATION_VERSION_KEY, generation_id);
    env.storage().persistent().get(&key)
}
