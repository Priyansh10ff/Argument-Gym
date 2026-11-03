import React, { useState, useEffect, useRef } from 'react';
import styles from './HvHSparring.module.css';
import { useQuery, useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '../lib/auth';

const cleanError = (e) => (e?.data || e?.message || '').replace(/^.*Uncaught Error:\s*/s, '').split('\n')[0];

export default function HvHSparring({ roomId: roomIdProp, roomCode, onBack }) {
  const auth = useAuth();
  const userId = auth.getPlayerId();

  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [joinAttempted, setJoinAttempted] = useState(false);
  const bottomRef = useRef(null);
  const inputRef  = useRef(null);

  // Resolve the room from the code when we arrived via an invite link.
  const roomByCode = useQuery(api.rooms.getRoomByCode, !roomIdProp && roomCode ? { roomCode } : 'skip');
  const roomId = roomIdProp || roomByCode?._id || null;

  const roomById = useQuery(api.rooms.getRoom, roomId ? { roomId } : 'skip');
  const room = roomById ?? roomByCode ?? null;
  const messages = useQuery(api.rooms.getMessages, roomId ? { roomId } : 'skip') || [];
  const analyses = useQuery(api.rooms.getAnalyses, roomId ? { roomId } : 'skip') || [];

  const addMessage = useMutation(api.rooms.addMessage);
  const joinRoom = useMutation(api.rooms.joinRoom);
  const requestVerdict = useMutation(api.rooms.requestVerdict);

  // Join once we're signed in (anonymous or Google).
  useEffect(() => {
    if (!roomCode || !userId || joinAttempted) return;
    setJoinAttempted(true);
    joinRoom({ roomCode }).catch((e) => setError(cleanError(e) || 'Could not join room.'));
  }, [roomCode, userId, joinAttempted, joinRoom]);

  const myPlayer = room?.playerIds?.indexOf(userId) ?? -1;
  const myPlayerIndex = myPlayer === -1 ? 0 : myPlayer + 1;
  const status = room?.status || 'waiting';
  const myTurn = status === 'active' && myPlayerIndex !== 0 && room.turn === myPlayerIndex;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    if (myTurn) inputRef.current?.focus();
  }, [messages.length, myTurn]);

  const send = async () => {
    if (!input.trim() || !myTurn || !roomId) return;
    const text = input.trim();
    setInput('');
    setError('');
    try {
      await addMessage({ roomId, text });
    } catch (e) {
      setInput(text);
      setError(cleanError(e) || 'Failed to send message.');
    }
  };

  const askVerdict = async () => {
    if (!roomId) return;
    setError('');
    try { await requestVerdict({ roomId }); }
    catch (e) { setError(cleanError(e) || 'Failed to request verdict.'); }
  };

  const last = analyses[analyses.length - 1];

  // ── Finished ──
  if (room?.verdict) {
    const verdict = room.verdict;
    const vp = room.playerNames.map((n, i) => ({ id: room.playerIds[i], name: n, stance: room.playerStances[i] }));
    const myIdx = vp.findIndex(p => p.id === userId);
    const myKey = myIdx === 0 ? 'player1' : myIdx === 1 ? 'player2' : null;
    const win = myKey && verdict.winner === myKey;
    const draw = verdict.winner === 'draw';
    const banner = !myKey ? (draw ? 'DRAW' : `${vp[verdict.winner === 'player1' ? 0 : 1]?.name || 'PLAYER'} WON`)
      : win ? 'YOU WON' : draw ? 'DRAW' : 'YOU LOST';
    return (
      <div className={styles.verdictWrap}>
        <div className={styles.noise} />
        <div className={styles.verdictInner}>
          <div className={`${styles.verdictBanner} ${win ? styles.vWon : draw ? styles.vDraw : styles.vLost}`}>{banner}</div>
          <div className={styles.vAnalysis}>
            <p className={styles.vLabel}>AI ANALYSIS</p>
            <p className={styles.vText}>"{verdict.overallAnalysis}"</p>
          </div>
          <div className={styles.vPlayers}>
            {vp.map((p, i) => {
              const pd = verdict[i === 0 ? 'player1' : 'player2'];
              const isMe = p.id === userId;
              return (
                <div key={i} className={`${styles.vCard} ${isMe ? styles.vCardMe : ''}`}>
                  <p className={styles.vPlayerName}>{p.name}{isMe ? ' (YOU)' : ''}</p>
                  <p className={styles.vScore}>{pd?.totalScore ?? 0}<span>/100</span></p>
                  {pd?.strengths?.map((s, j) => <p key={j} className={styles.vStrength}>+ {s}</p>)}
                  {pd?.weaknesses?.map((w, j) => <p key={j} className={styles.vWeakness}>− {w}</p>)}
                </div>
              );
            })}
          </div>
          {verdict.bestArgument && (
            <div className={styles.vBest}>
              <p className={styles.vLabel}>BEST ARGUMENT</p>
              <p className={styles.vText}>"{verdict.bestArgument}"</p>
            </div>
          )}
          <button className={styles.backBtn} onClick={onBack}>← BACK TO GYM</button>
        </div>
      </div>
    );
  }

  // ── Waiting / connecting / ended without verdict ──
  if (!room || status === 'waiting' || status === 'abandoned' || (status === 'finished' && !room.verdict)) {
    const title = !room ? (roomByCode === null ? 'ROOM NOT FOUND' : 'CONNECTING…')
      : status === 'abandoned' ? 'ROOM EXPIRED'
      : status === 'finished' ? 'DEBATE ENDED'
      : 'WAITING FOR OPPONENT';
    return (
      <div className={styles.waitWrap}>
        <div className={styles.noise} />
        <div className={styles.waitInner}>
          <div className={styles.waitTitle}>{title}</div>
          <div className={styles.codeBox}>
            <p className={styles.codeBoxLabel}>ROOM CODE</p>
            <p className={styles.codeBoxCode}>{roomCode || room?.roomCode}</p>
          </div>
          {room?.topic && <p className={styles.waitTopic}>Topic: <strong>{room.topic}</strong></p>}
          {error && <p className={styles.error}>{error}</p>}
          {status === 'waiting' && (
            <div className={styles.waitDots}>
              {[0, 1, 2].map(i => <span key={i} style={{ animationDelay: `${i * 0.2}s` }} />)}
            </div>
          )}
          <button className={styles.backBtn} onClick={onBack}>← {status === 'waiting' ? 'CANCEL' : 'BACK'}</button>
        </div>
      </div>
    );
  }

  // ── Active debate ──
  const isSpectatorHere = myPlayerIndex === 0;
  return (
    <div className={styles.wrap}>
      <div className={styles.arena}>
        <div className={styles.arenaHeader}>
          <span className={styles.arenaTopicChip}>{room.topic}</span>
          <div className={styles.arenaPlayers}>
            {room.playerNames.map((n, i) => (
              <span key={i} className={`${styles.playerTag} ${room.playerIds[i] === userId ? styles.myTag : ''}`}>
                {n} · {room.playerStances[i]?.toUpperCase()}{room.turn === i + 1 ? ' · TURN' : ''}
              </span>
            ))}
          </div>
          {room.spectatorCount > 0 && (
            <span style={{ fontFamily: 'var(--font-mono)', fontSize: '0.7rem', color: 'var(--yellow)' }}>
              👁 {room.spectatorCount}
            </span>
          )}
        </div>

        <div className={styles.feed}>
          {messages.map((msg) => {
            const isMe = msg.playerId === userId;
            return (
              <div key={msg._id} className={styles.msgBlock}>
                <div className={`${styles.msgLabel} ${isMe ? styles.myMsgLabel : ''}`}>{msg.playerName}</div>
                <div className={`${styles.bubble} ${isMe ? styles.myBubble : styles.oppBubble}`}>{msg.text}</div>
              </div>
            );
          })}

          {room.verdictPending && (
            <div className={styles.thinking}>
              <span className={styles.thinkDot} /><span className={styles.thinkDot} /><span className={styles.thinkDot} />
              <span className={styles.thinkLabel}>AI IS CALCULATING VERDICT…</span>
            </div>
          )}
          {room.verdictError && <div className={styles.errBox}>Verdict failed: {room.verdictError}. You can request it again.</div>}
          {error && <div className={styles.errBox}>{error}</div>}
          <div ref={bottomRef} />
        </div>

        <div className={styles.inputArea}>
          <div className={styles.inputRow}>
            <textarea
              ref={inputRef}
              className={styles.textarea}
              placeholder={
                isSpectatorHere ? 'You are not a player in this room.'
                : myTurn ? `Argue ${room.playerStances[myPlayer]}… (Ctrl+Enter to send)`
                : 'Waiting for your opponent…'
              }
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && send()}
              rows={2}
              maxLength={2000}
              disabled={!myTurn}
            />
            <button className={styles.sendBtn} onClick={send} disabled={!input.trim() || !myTurn}>→</button>
          </div>
          {!isSpectatorHere && room.messageCount >= 4 && (
            <button className={styles.verdictBtn} onClick={askVerdict} disabled={room.verdictPending}>
              {room.verdictPending ? 'JUDGING…' : 'REQUEST FINAL VERDICT'}
            </button>
          )}
        </div>
      </div>

      <div className={styles.monitor}>
        <p className={styles.monitorBadge}>AI MONITOR</p>
        <p className={styles.monitorSub}>Live scoring after each exchange</p>

        {analyses.length === 0 && (
          <p className={styles.monitorEmpty}>Scores appear after both players have sent a message.</p>
        )}

        {last && (
          <div className={styles.latestBox}>
            <p className={styles.roundTag}>ROUND {last.round}</p>
            {room.playerNames.map((pName, i) => {
              const pd = last[i === 0 ? 'player1' : 'player2'];
              const isMe = room.playerIds[i] === userId;
              return (
                <div key={i} className={`${styles.playerScoreRow} ${isMe ? styles.mineRow : ''}`}>
                  <div className={styles.psTop}>
                    <span className={styles.psName}>{pName}{isMe ? ' (YOU)' : ''}</span>
                    <div className={styles.psScores}>
                      <span>L:{pd?.logic ?? '–'}</span>
                      <span>E:{pd?.evidence ?? '–'}</span>
                      <span>O:{pd?.originality ?? '–'}</span>
                    </div>
                  </div>
                  {pd?.feedback && <p className={styles.psFeedback}>{pd.feedback}</p>}
                </div>
              );
            })}
            {last.keyInsight && (
              <div className={styles.insight}>
                <span className={styles.insightLabel}>KEY INSIGHT</span>
                <p className={styles.insightText}>{last.keyInsight}</p>
              </div>
            )}
            <div className={styles.momentum}>
              <span className={styles.momentumLabel}>MOMENTUM</span>
              <span className={styles.momentumVal}>
                {last.momentum === 'neutral' ? '— EVEN'
                  : last.momentum === 'player1' ? `▶ ${room.playerNames[0] || 'P1'}`
                  : `▶ ${room.playerNames[1] || 'P2'}`}
              </span>
            </div>
          </div>
        )}

        {analyses.length > 1 && (
          <div className={styles.history}>
            <p className={styles.historyLabel}>ROUND HISTORY</p>
            {analyses.slice(0, -1).reverse().map((a) => (
              <div key={a._id} className={styles.historyRow}>
                <span className={styles.histRound}>R{a.round}</span>
                <span className={styles.histWinner}>
                  {a.roundWinner === 'tie' ? 'TIE'
                    : a.roundWinner === 'player1' ? (room.playerNames[0] || 'P1')
                    : (room.playerNames[1] || 'P2')}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
