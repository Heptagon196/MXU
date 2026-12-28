//! Phase 3 Community UGC backend (GitHub Discussions + GitHub Repo/Subfolder
//! battle collections + external declarative AI Skills + Wiki localization packs & repos).

pub mod collections;
pub mod discussions;
pub mod github;
pub mod localization;
pub mod navigation;
pub mod skills;

#[cfg(test)]
mod tests;
