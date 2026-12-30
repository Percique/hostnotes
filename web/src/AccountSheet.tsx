import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Confirm } from './bits';
import { Icon } from './icons';
import { canChangeServer, changeServer } from './native';
import { useIsMobile } from './nav';
import { Sheet } from './Sheet';
import { getPendingGroups, hasUnsentChanges, logoutClean, setUsername, toast, useStore } from './store';

export function AccountSheet({ close, onLogout }: { close: () => void; onLogout: () => void }) {
  const s = useStore();
  const isMobile = useIsMobile();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [username, setUsernameInput] = useState(s.username ?? '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    if (!isMobile) dialogRef.current?.showModal();
  }, [isMobile]);

  const dismiss = () => {
    if (!isMobile) dialogRef.current?.close();
    else close();
  };

  const trimmedUser = username.trim();
  const userChanged = trimmedUser.length > 0 && trimmedUser !== (s.username ?? '');
  const pwdChanged = newPassword.length > 0;
  const canSave = s.online && !busy && currentPassword.length > 0 && (userChanged || pwdChanged);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError('');
    try {
      const payload: { currentPassword: string; username?: string; newPassword?: string } = { currentPassword };
      if (userChanged) payload.username = trimmedUser;
      if (pwdChanged) payload.newPassword = newPassword;
      const res = await api.updateAccount(payload);
      if (res.username) {
        setUsername(res.username);
        setUsernameInput(res.username);
      }
      setCurrentPassword('');
      setNewPassword('');
      toast(pwdChanged ? 'Account updated. Other sessions were signed out.' : 'Username updated');
      dismiss();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  };

  const requestLogout = () => {
    if (hasUnsentChanges()) {
      setConfirmLogout(true);
    } else {
      dismiss();
      void logoutClean().then(onLogout);
    }
  };

  const pendingCount = getPendingGroups().length;

  const content = (
    <div className="account-sheet-body">
      <div className="account-summary">
        <span className="account-avatar" aria-hidden="true">
          <Icon name="user" size={18} />
        </span>
        <div className="account-summary-meta">
          <strong>{s.username || 'Owner account'}</strong>
          <small>{s.online ? 'Signed in' : 'Offline — connect to update account'}</small>
        </div>
      </div>

      <form className="account-form" onSubmit={onSubmit}>
        <label className="field">
          <span>Username</span>
          <input
            type="text"
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={64}
            disabled={!s.online || busy}
            placeholder="Username"
            value={username}
            onChange={(e) => setUsernameInput(e.target.value)}
          />
        </label>

        <label className="field">
          <span>Current password</span>
          <div className="pw-field">
            <input
              type={showCurrent ? 'text' : 'password'}
              name="current-password"
              autoComplete="current-password"
              disabled={!s.online || busy}
              placeholder="Required to save changes"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
            <button
              type="button"
              className="icon pw-toggle"
              aria-label={showCurrent ? 'Hide current password' : 'Show current password'}
              aria-pressed={showCurrent}
              onClick={() => setShowCurrent((v) => !v)}
            >
              <Icon name={showCurrent ? 'eyeOff' : 'eye'} size={17} />
            </button>
          </div>
        </label>

        <label className="field">
          <span>New password</span>
          <div className="pw-field">
            <input
              type={showNew ? 'text' : 'password'}
              name="new-password"
              autoComplete="new-password"
              minLength={newPassword ? 8 : undefined}
              disabled={!s.online || busy}
              placeholder="Optional (at least 8 characters)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
            <button
              type="button"
              className="icon pw-toggle"
              aria-label={showNew ? 'Hide new password' : 'Show new password'}
              aria-pressed={showNew}
              onClick={() => setShowNew((v) => !v)}
            >
              <Icon name={showNew ? 'eyeOff' : 'eye'} size={17} />
            </button>
          </div>
        </label>

        <p className="account-hint">Changing your password keeps this session active and signs out other devices.</p>

        {error && <p className="account-error" role="alert">{error}</p>}

        <button type="submit" className="primary" disabled={!canSave}>
          {busy ? 'Saving…' : 'Save changes'}
        </button>
      </form>

      <div className="account-divider" />

      <div className="account-footer-actions">
        {canChangeServer() && (
          <button
            type="button"
            className="account-action-btn"
            onClick={() => {
              dismiss();
              changeServer();
            }}
          >
            <Icon name="server" size={17} />
            <span>Change server</span>
          </button>
        )}
        <button type="button" className="account-action-btn danger" onClick={requestLogout}>
          <Icon name="exit" size={17} />
          <span>Sign out</span>
        </button>
      </div>
    </div>
  );

  const confirm = confirmLogout ? (
    <Confirm
      title="Unsent changes"
      text={`${pendingCount === 1 ? '1 note has' : `${pendingCount} notes have`} unsent changes. Signing out will remove local copies and unsent edits from this device.`}
      action="Sign out and discard"
      onYes={() => {
        dismiss();
        void logoutClean().then(onLogout);
      }}
      close={() => setConfirmLogout(false)}
    />
  ) : null;

  if (isMobile) {
    return (
      <>
        <Sheet title="Account" onClose={close}>
          {content}
        </Sheet>
        {confirm}
      </>
    );
  }

  return (
    <>
      <dialog
        ref={dialogRef}
        className="switcher account-modal"
        aria-label="Account"
        onClose={close}
        onClick={(e) => { if (e.target === dialogRef.current) dialogRef.current?.close(); }}
      >
        <div className="move-modal-head outbox-modal-head">
          <h2>Account</h2>
          <button type="button" className="icon" aria-label="Close" onClick={() => dialogRef.current?.close()}>
            <Icon name="close" size={16} />
          </button>
        </div>
        {content}
      </dialog>
      {confirm}
    </>
  );
}
