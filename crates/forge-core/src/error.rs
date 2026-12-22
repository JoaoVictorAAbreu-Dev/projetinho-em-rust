//! Unified error type for the core. Every fallible public API returns `Result<T>`.
//! Errors carry a stable machine-readable `code()` that the HTTP layer maps to
//! status codes, so the UI can react meaningfully (e.g. show a permission prompt).

use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("permission denied: {0}")]
    PermissionDenied(String),
    #[error("security policy violation: {0}")]
    Security(String),
    #[error("timed out: {0}")]
    Timeout(String),
    #[error("cancelled")]
    Cancelled,
    #[error("incompatible: {0}")]
    Incompatible(String),
    #[error("plugin error: {0}")]
    Plugin(String),
    #[error("migration error: {0}")]
    Migration(String),
    #[error("{0}")]
    Other(String),
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::Db(_) => "db",
            Error::Io(_) => "io",
            Error::Json(_) => "json",
            Error::Invalid(_) => "invalid",
            Error::NotFound(_) => "not_found",
            Error::Conflict(_) => "conflict",
            Error::PermissionDenied(_) => "permission_denied",
            Error::Security(_) => "security",
            Error::Timeout(_) => "timeout",
            Error::Cancelled => "cancelled",
            Error::Incompatible(_) => "incompatible",
            Error::Plugin(_) => "plugin",
            Error::Migration(_) => "migration",
            Error::Other(_) => "other",
        }
    }
    pub fn invalid(m: impl Into<String>) -> Self { Error::Invalid(m.into()) }
    pub fn not_found(m: impl Into<String>) -> Self { Error::NotFound(m.into()) }
}

pub type Result<T> = std::result::Result<T, Error>;
