# CI/CD — automatic tests and deployment to the server

**What you get**

| Event | What happens |
|---|---|
| You open / update a **pull request** | GitHub runs the type-check, build and all tests (`CI` workflow). Nothing is deployed. |
| You **merge / push to `main`** | The same checks run. **Only if they pass**, the new version is copied to the EC2 server, dependencies are installed, the bot is restarted with pm2, and the deploy checks the bot is online and **not crash-looping**. |
| The restart looks unhealthy | The previous build is **restored automatically** and the run is marked failed. |
| You want to redeploy without a code change | Actions → **Deploy** → **Run workflow**. |

Never touched on the server: `.env`, `secrets/` (the GitHub App key) and `data/` (the SQLite database). They are excluded from the copy, so they are neither overwritten nor deleted.

```
 PR ──► CI (build + tests)                       main ──► CI ──► build ──► rsync to EC2 ──► npm ci ──► pm2 restart ──► health check
                                                                                                                       │ unhealthy
                                                                                                          restore dist.prev ◄─┘
```

---

## One-time setup (about 10 minutes)

### 1. Check the server

On EC2 you should already have the bot running under pm2 from `~/devops-taskbot`:
```bash
pm2 ls                                  # devops-taskbot → online   (use: nvm use 24.16.0 first if pm2 isn't found)
ls ~/.nvm/versions/node/                # v22.23.2 (runs the bot) and v24.16.0 (has pm2)
```
If your Node versions differ, set the repository variables in step 3.

### 2. Create a dedicated deploy key

On your Mac:
```bash
ssh-keygen -t ed25519 -C "github-actions-deploy" -f ~/.ssh/devops-taskbot-deploy -N ""

# let that key log in to the server
ssh ubuntu@<EC2-IP> "cat >> ~/.ssh/authorized_keys" < ~/.ssh/devops-taskbot-deploy.pub

# test it
ssh -i ~/.ssh/devops-taskbot-deploy ubuntu@<EC2-IP> 'echo deploy key works'
```
Use this key for deployment **only**, so it can be revoked on its own (delete its line from `authorized_keys`).

### 3. Add the secrets in GitHub

Repository → **Settings → Environments → New environment** → name it **`production`**.
*(Optional but recommended: tick **Required reviewers** and add yourself — every deploy then waits for a click.)*

Inside that environment add these **secrets**:

| Secret | Value |
|---|---|
| `EC2_HOST` | the server's public IP or DNS name |
| `EC2_USER` | `ubuntu` |
| `EC2_SSH_KEY` | the **private** key — the whole contents of `~/.ssh/devops-taskbot-deploy`, including the `BEGIN` / `END` lines |
| `EC2_PORT` | *(optional, only if SSH isn't on 22)* |

And, only if yours differ from the defaults, these **variables**:

| Variable | Default |
|---|---|
| `EC2_APP_DIR` | `devops-taskbot` (relative to the SSH user's home) |
| `EC2_NODE_APP_VERSION` | `22.23.2` |
| `EC2_NODE_PM2_VERSION` | `24.16.0` |
| `EC2_PM2_NAME` | `devops-taskbot` |

### 4. Make sure GitHub can reach the server

GitHub's runners connect from changing IP addresses, so SSH (port 22) must be reachable from the internet — key-only login, which is the EC2 default, is what keeps that safe. If you restrict SSH to your own IP in the security group, deployments will time out; either open port 22 to `0.0.0.0/0` (key-only), or use a self-hosted runner / AWS SSM instead.

Also give the instance an **Elastic IP** (or use a DNS name) so `EC2_HOST` doesn't change when the instance restarts.

### 5. (Recommended) Protect `main`

Settings → **Branches** → add a rule for `main` → **Require status checks** → select **Build and test**. Then nothing broken can be merged, and therefore nothing broken can be deployed.

---

## Using it

1. Work on a branch, open a pull request → the **CI** check runs.
2. Merge → **Deploy** starts. Watch it under the repository's **Actions** tab; the summary says `Deployed abc1234 to the EC2 server ✅`.
3. Check the bot: `pm2 logs devops-taskbot --lines 30` shows the usual startup lines.

**Manual rollback** (on the server): `cd ~/devops-taskbot && bash scripts/deploy-remote.sh rollback`.
**Manual deploy** (on the server, if you ever need it): `bash scripts/deploy-remote.sh deploy`.

---

## Troubleshooting

| You see | Cause / fix |
|---|---|
| `Missing secret EC2_…` | Step 3 isn't finished — add the secret to the **production** environment. |
| `Host key verification failed` / SSH timeout | The server isn't reachable from GitHub (step 4) or `EC2_HOST` is wrong. |
| `Permission denied (publickey)` | The public key isn't in `~/.ssh/authorized_keys` for `EC2_USER`, or `EC2_SSH_KEY` was pasted without its `BEGIN`/`END` lines. |
| `npm ci` fails compiling `better-sqlite3` | `sudo apt install -y build-essential python3` on the server (one time). |
| `Node 22.23.2 is not installed` | `nvm install 22.23.2`, or set `EC2_NODE_APP_VERSION` to a version you have. |
| `devops-taskbot is not healthy` | The bot started but crashed or exited — the run prints its last log lines, and the previous build is restored. Usually a bad `.env` value; fix it on the server and re-run **Deploy**. |

## Good to know

- **Server-only config:** `.env`, `secrets/` and `data/` live only on the server. A change that needs a new `.env` setting must be added there *before* the deploy that uses it.
- **Build happens on GitHub**, the server only installs dependencies and restarts, so a broken build never reaches it.
- **Rollback restores the code, not the dependencies.** In the rare case a deploy changed `package-lock.json` incompatibly, run `npm ci` on the server after a rollback.
- The first push after adding these files also triggers a deploy — add the secrets first, or that first deploy will stop at "Missing secret" (harmlessly; the tests still run).
