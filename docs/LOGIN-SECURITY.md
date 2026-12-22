# Login security

## What it does

- **Two-step sign-in.** After the password, office users type a 6-digit code from an
  authenticator app (Google Authenticator or Microsoft Authenticator).
  - Head office must always use it.
  - Branch office logins (branch admin, branch office) must use it while
    *Logins & security → Require for branch offices* is ticked. It is ticked by default.
  - Reps' phones do not use it.
  - Anyone who must use it and has not set it up is asked to, the next time they open the app.
- **Backup codes.** Turning two-step sign-in on shows 10 one-time backup codes, for a lost
  phone. *My sign-in & security* can make new ones.
- **Sessions.** Office and head-office logins stay signed in for 7 days and reps for 30.
  - *My sign-in & security → Sign out on all other devices* ends every other session.
  - Changing a password, or turning two-step sign-in on or off, does the same.
- **Temporary passwords.** A password chosen by someone else must be replaced at the next
  sign-in. That covers a new user, a password set in Settings and a reset.
- **Limits.** Five wrong codes, or five wrong current passwords, lock that step for 15 minutes.
- **History.** Sign-ins, wrong codes, backup-code use, resets and policy changes appear in
  Activity history under *Sign-ins & security*.

## Where

| Who | Their own login | Other logins |
|---|---|---|
| Head office | Click your name (top right) | *Logins & security* tab: every branch |
| Branch admin | Click your name (bottom of the menu) | Menu → *Logins & security*: own branch only |
| Branch office | Click your name (bottom of the menu) | None |

From *Logins & security* you can:
- **reset someone's password** (you see a temporary password once),
- **reset two-step sign-in** (for a lost or new phone),
- **sign a login out everywhere**.

## Locked out completely

Use this when nobody who can reset a login is able to sign in. For example, head office lost
the phone and the backup codes.

Run this with the live database:

```
railway run node scripts/reset-login.js <username>
```

Or run `node scripts/reset-login.js <username>` in the Railway service's shell.

The script:
- prints a temporary password,
- turns off two-step sign-in for that login,
- signs it out everywhere,
- records `SECURITY_RESET_BY_SCRIPT` in the history.

The person then chooses a new password and sets up the authenticator app again.

## Test servers only

`TWO_FACTOR_ENFORCEMENT=off` stops anyone being made to set up two-step sign-in. Use it for
automated tests and training copies. **Never set it on the live site.** The server prints a
warning at start-up when it is set.
