//! A pending invitation grants no access until a password is set.
use chrono::{Duration, Utc};
use serde::Serialize;
use serde_json::json;
use sqlx::SqliteConnection;

use super::{Creation, insert_user};
use crate::error::{Result, ServiceError};
use crate::hashing::sha256_hex;
use crate::ids::{InvitationId, UserId};
use crate::model::user::{NewUser, User};
use crate::service::{App, Ctx, events};
use crate::{random, time};

#[derive(Serialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct Invitation {
    #[schema(value_type = String)]
    id: InvitationId,
    is_admin: bool,
    created_at: String,
    expires_at: String,
}

#[derive(Serialize, utoipa::ToSchema)]
pub struct Issued {
    invitation: Invitation,
    /// Only returned at issuance. Put it in the URL fragment, never the path.
    token: String,
    public_url: Option<String>,
}

fn invalid() -> ServiceError {
    ServiceError::invalid("invalid_invitation", "this invitation is no longer valid")
}

pub async fn pending(ctx: &Ctx<'_>) -> Result<Vec<Invitation>> {
    ctx.actor.require_session_or_cli()?;
    Ok(sqlx::query_as(
        "SELECT id, is_admin, created_at, expires_at FROM invitations
         WHERE expires_at > ? ORDER BY id DESC",
    )
    .bind(time::now_ts())
    .fetch_all(&ctx.app.db.read)
    .await?)
}

async fn take(tx: &mut SqliteConnection, id: InvitationId) -> Result<bool> {
    sqlx::query_scalar("DELETE FROM invitations WHERE id = ? AND expires_at > ? RETURNING is_admin")
        .bind(id)
        .bind(time::now_ts())
        .fetch_optional(tx)
        .await?
        .ok_or_else(invalid)
}

pub async fn issue(ctx: &Ctx<'_>, is_admin: bool, replace: Option<InvitationId>) -> Result<Issued> {
    ctx.actor.require_session_or_cli()?;
    let issuer = ctx.actor.require_user()?;
    let mut tx = ctx.app.db.write.begin().await?;
    let is_admin = match replace {
        Some(id) => take(&mut tx, id).await?,
        None => is_admin,
    };
    let now = Utc::now();
    let invitation = Invitation {
        id: InvitationId::new(),
        is_admin,
        created_at: time::ts(now),
        expires_at: time::ts(now + Duration::hours(24)),
    };
    let token = random::base62(44);
    sqlx::query("DELETE FROM invitations WHERE expires_at <= ?")
        .bind(&invitation.created_at)
        .execute(&mut *tx)
        .await?;
    // Re-check authority inside the write transaction in case of a concurrent demotion.
    let inserted = sqlx::query(
        "INSERT INTO invitations(id, token_hash, created_by, is_admin, created_at, expires_at)
        SELECT ?, ?, id, ?, ?, ? FROM users WHERE id = ? AND is_admin = 1 AND disabled_at IS NULL",
    )
    .bind(invitation.id)
    .bind(sha256_hex(token.as_bytes()))
    .bind(is_admin)
    .bind(&invitation.created_at)
    .bind(&invitation.expires_at)
    .bind(issuer)
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() != 1 {
        return Err(ServiceError::forbidden(
            "admin_required",
            "administrator required",
        ));
    }
    events::record(
        &mut tx,
        &ctx.actor,
        "invitation.issue",
        None,
        json!({"id": invitation.id, "is_admin": is_admin, "replaces": replace}),
    )
    .await?;
    tx.commit().await?;
    Ok(Issued {
        invitation,
        token,
        public_url: ctx
            .app
            .config
            .public_url
            .as_ref()
            .map(|url| url.origin().ascii_serialization()),
    })
}

pub async fn revoke(ctx: &Ctx<'_>, id: InvitationId) -> Result<()> {
    ctx.actor.require_session_or_cli()?;
    let mut tx = ctx.app.db.write.begin().await?;
    take(&mut tx, id).await?;
    events::record(
        &mut tx,
        &ctx.actor,
        "invitation.revoke",
        None,
        json!({"id": id}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Reject unknown links before spending a password hash on the request.
pub async fn preview(app: &App, token: &str) -> Result<bool> {
    sqlx::query_scalar("SELECT is_admin FROM invitations WHERE token_hash = ? AND expires_at > ?")
        .bind(sha256_hex(token.as_bytes()))
        .bind(time::now_ts())
        .fetch_optional(&app.db.read)
        .await?
        .ok_or_else(invalid)
}

pub async fn accept(ctx: &Ctx<'_>, token: &str, new: NewUser) -> Result<User> {
    preview(ctx.app, token).await?;
    insert_user(
        ctx,
        new,
        Creation::Invitation(&sha256_hex(token.as_bytes())),
    )
    .await
}

/// Claim and insert share one transaction. A name conflict rolls the claim back.
pub(super) async fn consume(
    tx: &mut SqliteConnection,
    hash: &str,
) -> Result<(InvitationId, UserId, bool)> {
    sqlx::query_as(
        "DELETE FROM invitations WHERE token_hash = ? AND expires_at > ? RETURNING id, created_by, is_admin")
        .bind(hash)
        .bind(time::now_ts())
        .fetch_optional(tx)
        .await?
        .ok_or_else(invalid)
}
