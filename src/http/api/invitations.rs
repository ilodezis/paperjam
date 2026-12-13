//! Administrators issue one-time invitations. Only the recipient supplies credentials.
use axum::Json;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum_extra::extract::CookieJar;
use secrecy::SecretString;
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;

use crate::error::ServiceError;
use crate::http::auth::{self, Principal};
use crate::http::{ApiJson, ApiPath, ApiResult, HttpState};
use crate::ids::InvitationId;
use crate::model::user::{NewUser, SessionToken};
use crate::service::{Actor, Via, users};
use users::invitations::{self, Invitation, Issued};

const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "no-store")];
type IssuedResponse = (
    StatusCode,
    [(header::HeaderName, &'static str); 1],
    Json<Issued>,
);

/// List unclaimed, unexpired invitations without their secrets.
#[utoipa::path(get, path = "/invitations", tag = "users", security(("session_cookie" = [])),
    responses((status = 200, description = "Pending invitations", body = [Invitation])))]
pub async fn pending(
    State(state): State<HttpState>,
    principal: Principal,
) -> ApiResult<Json<Vec<Invitation>>> {
    principal.require_admin_session()?;
    Ok(Json(
        invitations::pending(&state.app.ctx(principal.actor)).await?,
    ))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Invite {
    #[serde(default)]
    is_admin: bool,
}

/// Issue an invitation valid for 24 hours. The token is only returned once.
#[utoipa::path(post, path = "/invitations", tag = "users", security(("session_cookie" = [])),
    request_body = Invite, responses((status = 201, description = "New invitation", body = Issued)))]
pub async fn invite(
    State(state): State<HttpState>,
    principal: Principal,
    ApiJson(body): ApiJson<Invite>,
) -> ApiResult<IssuedResponse> {
    principal.require_admin_session()?;
    let result = invitations::issue(&state.app.ctx(principal.actor), body.is_admin, None).await?;
    Ok((StatusCode::CREATED, NO_STORE, Json(result)))
}

/// Replace an invitation, invalidating the original link.
#[utoipa::path(post, path = "/invitations/{id}", tag = "users", security(("session_cookie" = [])),
    params(("id" = String, Path, description = "Invitation ID")),
    responses((status = 201, description = "Replacement invitation", body = Issued)))]
pub async fn renew_invitation(
    State(state): State<HttpState>,
    principal: Principal,
    ApiPath(id): ApiPath<InvitationId>,
) -> ApiResult<IssuedResponse> {
    principal.require_admin_session()?;
    let result = invitations::issue(&state.app.ctx(principal.actor), false, Some(id)).await?;
    Ok((StatusCode::CREATED, NO_STORE, Json(result)))
}

/// Revoke a pending invitation.
#[utoipa::path(delete, path = "/invitations/{id}", tag = "users", security(("session_cookie" = [])),
    params(("id" = String, Path, description = "Invitation ID")),
    responses((status = 204, description = "Invitation revoked")))]
pub async fn revoke_invitation(
    State(state): State<HttpState>,
    principal: Principal,
    ApiPath(id): ApiPath<InvitationId>,
) -> ApiResult<StatusCode> {
    principal.require_admin_session()?;
    invitations::revoke(&state.app.ctx(principal.actor), id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, utoipa::ToSchema)]
pub struct InvitationToken {
    token: String,
}

/// Check a link without spending it. The secret never appears in an HTTP URL.
#[utoipa::path(post, path = "/auth/invitation", tag = "auth", request_body = InvitationToken,
    responses((status = 200, description = "Proposed role", body = Value),
              (status = 422, description = "Invalid or expired invitation")))]
pub async fn preview_invitation(
    State(state): State<HttpState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ApiJson(body): ApiJson<InvitationToken>,
) -> ApiResult<Json<Value>> {
    state
        .limiter
        .allow_invitation(state.client_addr.resolve(peer, &headers))?;
    let admin = invitations::preview(&state.app, &body.token).await?;
    Ok(Json(
        json!({"is_admin": admin, "passkeys_available": state.app.passkeys.available()}),
    ))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Join {
    token: String,
    username: String,
    display_name: Option<String>,
    password: String,
    locale: Option<String>,
}

/// Claim an invitation and open a session for the new account.
#[utoipa::path(post, path = "/auth/join", tag = "auth", request_body = Join,
    responses((status = 200, description = "Signed-in user", body = Value),
              (status = 409, description = "Username taken or already signed in"),
              (status = 422, description = "Invalid invitation or account details"),
              (status = 429, description = "Too many attempts")))]
pub async fn accept_invitation(
    State(state): State<HttpState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    ApiJson(body): ApiJson<Join>,
) -> ApiResult<(CookieJar, Json<Value>)> {
    state
        .limiter
        .allow_invitation(state.client_addr.resolve(peer, &headers))?;
    if let Some(cookie) = jar.get(auth::session_cookie_name(state.secure_cookies))
        && users::resolve_session(&state.app, &SessionToken(cookie.value().to_string()))
            .await
            .is_ok()
    {
        return Err(ServiceError::conflict("already_signed_in", "sign out before joining").into());
    }
    if body
        .display_name
        .as_deref()
        .is_some_and(|name| name.trim().chars().count() > 100)
    {
        return Err(ServiceError::invalid(
            "display_name_too_long",
            "display names are at most 100 characters",
        )
        .into());
    }
    let ctx = state.app.ctx(Actor {
        user_id: None,
        via: Via::Web,
    });
    let user = invitations::accept(
        &ctx,
        &body.token,
        NewUser {
            username: body.username,
            display_name: body.display_name.unwrap_or_default(),
            password: SecretString::from(body.password),
            locale: body.locale.unwrap_or_else(|| "en".to_owned()),
            is_admin: false,
        },
    )
    .await?;
    auth::signed_in(&state, &ctx, jar, &user).await
}
