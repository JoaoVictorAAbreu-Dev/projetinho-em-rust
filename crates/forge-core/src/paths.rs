//! Filesystem layout. Everything FORGE writes lives under one root so that tests,
//! portable installs and multiple profiles are trivial (`FORGE_HOME` overrides).

use std::path::{Path, PathBuf};
use crate::Result;

#[derive(Debug, Clone)]
pub struct AppPaths {
    pub root: PathBuf,
    pub db: PathBuf,
    pub config: PathBuf,
    pub config_backups: PathBuf,
    pub plugins: PathBuf,
    pub logs: PathBuf,
    pub run: PathBuf,
}

impl AppPaths {
    pub fn at(root: impl AsRef<Path>) -> Self {
        let root = root.as_ref().to_path_buf();
        AppPaths {
            db: root.join("forge.db"),
            config: root.join("config.toml"),
            config_backups: root.join("config-backups"),
            plugins: root.join("plugins"),
            logs: root.join("logs"),
            run: root.join("run"),
            root,
        }
    }

    /// `$FORGE_HOME`, else `$XDG_DATA_HOME/forge`, else `~/.local/share/forge`.
    pub fn default_location() -> Self {
        if let Ok(h) = std::env::var("FORGE_HOME") { return Self::at(h); }
        let base = std::env::var("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|_| {
            home_dir().join(".local/share")
        });
        Self::at(base.join("forge"))
    }

    /// Creates directories with owner-only permissions (0700): the data dir contains the
    /// API token and the database, which must not be readable by other local users.
    pub fn ensure(&self) -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        for d in [&self.root, &self.config_backups, &self.plugins, &self.logs, &self.run] {
            std::fs::create_dir_all(d)?;
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }
}

pub fn home_dir() -> PathBuf {
    std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("/"))
}

/// Write a file atomically: temp file in same dir → fsync → rename → fsync dir.
/// A crash at any point leaves either the old or the new content, never a torn file.
pub fn atomic_write(path: &Path, data: &[u8], mode: u32) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt};
    let dir = path.parent().ok_or_else(|| crate::Error::invalid("path has no parent"))?;
    let tmp = dir.join(format!(".{}.tmp-{}", path.file_name().and_then(|s| s.to_str()).unwrap_or("f"), crate::util::new_id()));
    {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    if let Ok(d) = std::fs::File::open(dir) { let _ = d.sync_all(); }
    Ok(())
}
