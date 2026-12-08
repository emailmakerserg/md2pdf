# SSH Keys on Windows → VPS: Quick Cheatsheet

In short: generate the key pair **on Windows**, copy **only the public key** (`.pub`) to
the server, and never share the private key (the file without `.pub`).

Tested on Windows 10/11 with built-in OpenSSH 8.9+ (`ssh -V`).

## 1. Generate a Key Pair

PowerShell:

```powershell
ssh-keygen -t ed25519 -a 100 -C "user@workstation" -f "$env:USERPROFILE\.ssh\my_vps_ed25519"
```

- `-t ed25519` — modern, compact, and secure key type;
- `-C` — label/comment to identify the key;
- `-f` — output path (defaults to `id_ed25519`);
- passphrase is optional; for unattended scripts pass `-N '""'`.

This creates two files:

| File | What it is | Who can see it |
| --- | --- | --- |
| `my_vps_ed25519` | private key | **nobody** — keep local and secret |
| `my_vps_ed25519.pub` | public key | safe to put on servers |

View the public key and fingerprint:

```powershell
Get-Content "$env:USERPROFILE\.ssh\my_vps_ed25519.pub"
ssh-keygen -lf "$env:USERPROFILE\.ssh\my_vps_ed25519.pub"
```

## 2. Fix Private Key Permissions (Windows)

If `ssh` complains about `UNPROTECTED PRIVATE KEY FILE`, restrict permissions to your user:

```powershell
icacls "$env:USERPROFILE\.ssh\my_vps_ed25519" /inheritance:r /grant:r "$($env:USERNAME):(R)"
```

## 3. Install the Public Key on the Server

### Option A — via `scp`

While password login is still enabled:

```powershell
$key = "$env:USERPROFILE\.ssh\my_vps_ed25519.pub"
scp $key root@<server-ip>:/tmp/newkey.pub
ssh root@<server-ip> "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat /tmp/newkey.pub >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && rm /tmp/newkey.pub"
```

Note `>>`: it **appends** the key without overwriting existing entries.

### Option B — via Provider Web Console

Open the VNC/web console in your VPS dashboard and run:

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
nano ~/.ssh/authorized_keys
```

Paste the `.pub` line on a **single line**, save (`Ctrl+O`, `Enter`, `Ctrl+X`), and set permissions:

```bash
chmod 600 ~/.ssh/authorized_keys
```

## 4. Test Login

```powershell
ssh -i "$env:USERPROFILE\.ssh\my_vps_ed25519" root@<server-ip> whoami
```

## 5. Add a Shortcut in `~/.ssh/config`

`C:\Users\<you>\.ssh\config`:

```
Host my-vps
    HostName <server-ip>
    User root
    IdentityFile ~/.ssh/my_vps_ed25519
    IdentitiesOnly yes
    ServerAliveInterval 30
```

Then simply run:

```powershell
ssh my-vps
scp file.txt my-vps:/tmp/
```

## 6. SSH Agent (Optional, for Passphrase-Protected Keys)

```powershell
Get-Service ssh-agent | Set-Service -StartupType Automatic
Start-Service ssh-agent
ssh-add "$env:USERPROFILE\.ssh\my_vps_ed25519"
```

## 7. Harden SSH on the Server

Keep an active SSH session open while testing changes so you don't lock yourself out:

```bash
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
sudo sshd -t && sudo systemctl reload ssh
```

## 8. Troubleshooting

| Message | Cause | Fix |
| --- | --- | --- |
| `Permission denied (publickey)` | Key missing from `authorized_keys`, wrong user, or wrong file | Run `ssh -v ...` and verify `~/.ssh/authorized_keys` on the server |
| `UNPROTECTED PRIVATE KEY FILE` | Overly broad Windows ACLs | Run the `icacls` command from step 2 |
| `REMOTE HOST IDENTIFICATION HAS CHANGED` | Server reinstalled / host key rotated | `ssh-keygen -R <server-ip>` |
| `kex_exchange_identification: Connection closed` | `fail2ban` triggered after failed logins | Wait 15–30 min or unban via provider console |
| Still prompts for password | CRLF line endings or loose permissions | `chmod g-w ~; chmod 700 ~/.ssh; chmod 600 ~/.ssh/authorized_keys` |
| `Connection refused` | `sshd` listens on a non-default port | Pass `-p <port>` |
