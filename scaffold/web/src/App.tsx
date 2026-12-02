import { useCallback, useEffect, useRef, useState } from 'react';
import './App.css';

interface WorkspaceRole {
  id: string;
  role: string;
}

interface Me {
  sub: string;
  workspaces: WorkspaceRole[];
}

interface Conversation {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: string;
  last_message_at: string;
}

interface ThreadMessage {
  id: string;
  client_ref?: string;
  direction: 'inbound' | 'outbound';
  text: string;
  status?: string;
  ts: string;
}

function formatReadableTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec >= 0 && diffSec < 60) return 'just now';
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [loadingMe, setLoadingMe] = useState(true);
  const [workspace, setWorkspace] = useState('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [claimingContact, setClaimingContact] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');

  const selectedContactRef = useRef<string | null>(null);
  selectedContactRef.current = selectedContact;
  const lastSeqRef = useRef<number | null>(null);
  const threadBottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    fetch('/api/me', { credentials: 'include' })
      .then(async (res) => {
        console.log('[auth] GET /api/me status:', res.status);
        if (!res.ok) return null;
        return (await res.json()) as Me;
      })
      .then((user) => {
        setMe(user);
        if (user && user.workspaces.length > 0) {
          setWorkspace(user.workspaces[0].id);
        }
      })
      .catch(() => setMe(null))
      .finally(() => setLoadingMe(false));
  }, []);

  const loadConversations = useCallback(async (ws: string) => {
    if (!ws) return;
    const res = await fetch(`/api/conversations?workspace=${encodeURIComponent(ws)}`, {
      credentials: 'include',
    });
    if (!res.ok) return;
    const data = (await res.json()) as { conversations: Conversation[] };
    setConversations(data.conversations);
  }, []);

  const loadMessages = useCallback(async (ws: string, contact: string) => {
    const res = await fetch(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(ws)}`,
      { credentials: 'include' },
    );
    if (!res.ok) return;
    const data = (await res.json()) as { messages: ThreadMessage[] };
    setMessages(data.messages);
  }, []);

  useEffect(() => {
    if (!workspace) return;
    setSelectedContact(null);
    setMessages([]);
    setStatusMsg('');
    lastSeqRef.current = null;
    void loadConversations(workspace);
  }, [workspace, loadConversations]);

  useEffect(() => {
    if (!workspace || !selectedContact) {
      setMessages([]);
      return;
    }
    void loadMessages(workspace, selectedContact);
  }, [workspace, selectedContact, loadMessages]);

  useEffect(() => {
    threadBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, selectedContact]);

  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const afterParam =
        lastSeqRef.current !== null ? `&after=${lastSeqRef.current}` : '';
      const url = `${proto}//${window.location.host}/ws?workspace=${encodeURIComponent(workspace)}${afterParam}`;
      ws = new WebSocket(url);

      ws.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as {
            seq?: number;
            type?: string;
            contact?: string;
            assignee?: string | null;
            client_ref?: string;
            status?: string;
          };
          if (typeof frame.seq === 'number') {
            lastSeqRef.current = frame.seq;
          }
          if (frame.type === 'message.inbound') {
            void loadConversations(workspace);
            if (frame.contact && frame.contact === selectedContactRef.current) {
              void loadMessages(workspace, frame.contact);
            }
          } else if (frame.type === 'conversation.assigned' && frame.contact) {
            setConversations((prev) =>
              prev.map((c) =>
                c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c,
              ),
            );
          } else if (frame.type === 'message.status' && frame.client_ref && frame.status) {
            setMessages((prev) =>
              prev.map((m) =>
                m.client_ref === frame.client_ref ? { ...m, status: frame.status } : m,
              ),
            );
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (!cancelled) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [workspace, loadConversations, loadMessages]);

  async function handleClaim(e: React.MouseEvent, contact: string) {
    e.stopPropagation();
    setStatusMsg('');
    setClaimingContact(contact);
    try {
      const res = await fetch('/api/claim', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace, contact }),
      });
      if (res.status === 409) {
        setStatusMsg(`Cannot claim ${contact}: held by another agent`);
        return;
      }
      if (!res.ok) {
        setStatusMsg(`Claim failed (${res.status})`);
        return;
      }
      const data = (await res.json()) as { assignee: string | null };
      setConversations((prev) =>
        prev.map((c) => (c.contact === contact ? { ...c, assignee: data.assignee } : c)),
      );
    } finally {
      setClaimingContact(null);
    }
  }

  async function handleSendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedContact || !replyText.trim() || sendingReply) return;
    setStatusMsg('');
    setSendingReply(true);
    const text = replyText.trim();
    try {
      const res = await fetch('/api/reply', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspace, contact: selectedContact, text }),
      });
      if (!res.ok) {
        setStatusMsg(`Send failed (${res.status})`);
        return;
      }
      const data = (await res.json()) as { client_ref: string; status: string };
      setReplyText('');
      setMessages((prev) => [
        ...prev,
        {
          id: data.client_ref,
          client_ref: data.client_ref,
          direction: 'outbound',
          text,
          status: data.status,
          ts: new Date().toISOString(),
        },
      ]);
    } finally {
      setSendingReply(false);
    }
  }

  async function handleSignOut() {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    setMe(null);
    setWorkspace('');
    setConversations([]);
    setSelectedContact(null);
    setMessages([]);
  }

  if (loadingMe) {
    return (
      <main className="sb-center-screen">
        <div className="sb-login-card">
          <p style={{ margin: 0 }}>Loading Switchboard…</p>
        </div>
      </main>
    );
  }

  if (!me) {
    return (
      <main className="sb-center-screen">
        <div className="sb-login-card">
          <h1>Switchboard</h1>
          <p>Sign in with your team account to open your shared inbox.</p>
          <a className="sb-primary-link" href="http://localhost:4000/auth/login">
            Sign in with IdP
          </a>
        </div>
      </main>
    );
  }

  const activeConv = conversations.find((c) => c.contact === selectedContact) ?? null;

  return (
    <div className="sb-shell">
      <header className="sb-topbar">
        <div className="sb-topbar-left">
          <span className="sb-brand">Switchboard</span>
          {me.workspaces.length > 1 ? (
            <div className="sb-pill-group" role="group" aria-label="Workspaces">
              {me.workspaces.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setWorkspace(w.id)}
                  className={`sb-pill-btn${w.id === workspace ? ' active' : ''}`}
                >
                  {w.id} ({w.role})
                </button>
              ))}
            </div>
          ) : (
            <span className="sb-ws-badge">{workspace}</span>
          )}
        </div>

        <div className="sb-topbar-right">
          <span className="sb-user-label">
            Signed in as <strong>{me.sub}</strong>
          </span>
          <a className="sb-ghost-link" href="http://localhost:4000/auth/login">
            Switch user
          </a>
          <button type="button" className="sb-ghost-btn" onClick={() => void handleSignOut()}>
            Sign out
          </button>
        </div>
      </header>

      {statusMsg && <div className="sb-error-banner">{statusMsg}</div>}

      <div className="sb-main">
        <aside className="sb-sidebar">
          <div className="sb-sidebar-header">Conversations ({conversations.length})</div>
          {conversations.length === 0 ? (
            <div className="sb-empty-state">
              <h3>No conversations yet</h3>
              <p>Incoming customer messages for {workspace} will appear here.</p>
            </div>
          ) : (
            <ul className="sb-conv-list">
              {conversations.map((c) => {
                const isSelected = selectedContact === c.contact;
                const isClaimedByMe = c.assignee === me.sub;
                const isClaiming = claimingContact === c.contact;

                return (
                  <li
                    key={c.contact}
                    onClick={() => setSelectedContact(c.contact)}
                    className={`sb-conv-card${isSelected ? ' selected' : ''}`}
                  >
                    <div className="sb-conv-top">
                      <span className="sb-conv-contact">{c.contact}</span>
                      <span className="sb-conv-time" title={new Date(c.last_message_at).toLocaleString()}>
                        {formatReadableTime(c.last_message_at)}
                      </span>
                    </div>

                    <div className="sb-conv-bottom">
                      <span className={`sb-badge ${c.assignee ? 'assigned' : 'unassigned'}`}>
                        {c.assignee ? c.assignee : 'unassigned'}
                      </span>
                      <button
                        type="button"
                        disabled={isClaimedByMe || isClaiming}
                        onClick={(e) => void handleClaim(e, c.contact)}
                        className={`sb-claim-btn${isClaimedByMe ? ' claimed' : ''}`}
                      >
                        {isClaiming ? 'Claiming…' : isClaimedByMe ? 'Claimed' : 'Claim'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section className="sb-thread-panel">
          {!selectedContact ? (
            <div className="sb-empty-state">
              <h3>Select a conversation</h3>
              <p>Choose a contact from the left to view messages and reply.</p>
            </div>
          ) : (
            <>
              <div className="sb-thread-header">
                <h2 className="sb-thread-title">{selectedContact}</h2>
                {activeConv && (
                  <span className={`sb-badge ${activeConv.assignee ? 'assigned' : 'unassigned'}`}>
                    {activeConv.assignee ? `Assigned to ${activeConv.assignee}` : 'Unassigned'}
                  </span>
                )}
              </div>

              <div className="sb-messages">
                {messages.length === 0 ? (
                  <div className="sb-empty-state">
                    <h3>No messages yet</h3>
                    <p>Send a reply below to start the conversation.</p>
                  </div>
                ) : (
                  messages.map((m) => (
                    <div key={m.id} className={`sb-msg-row ${m.direction}`}>
                      <div className="sb-bubble">{m.text}</div>
                      <div className="sb-msg-meta">
                        {new Date(m.ts).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                        {m.status ? ` · ${m.status}` : ''}
                      </div>
                    </div>
                  ))
                )}
                <div ref={threadBottomRef} />
              </div>

              <form onSubmit={(e) => void handleSendReply(e)} className="sb-reply-bar">
                <input
                  type="text"
                  className="sb-reply-input"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder={`Reply to ${selectedContact}…`}
                  disabled={sendingReply}
                />
                <button
                  type="submit"
                  className="sb-send-btn"
                  disabled={sendingReply || !replyText.trim()}
                >
                  {sendingReply ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
