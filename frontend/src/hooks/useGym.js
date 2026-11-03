import { useState, useCallback, useRef, useEffect } from 'react';
import { useAction } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '../lib/auth';
import { streamArgue, parseSSEStream, StreamError } from '../lib/api';

export const PHASES = {
  LANDING:          'landing',
  STATEMENT:        'statement',
  EXTRACTING:       'extracting',
  CLAIMS_CONFIRM:   'claims_confirm',
  SPARRING:         'sparring',
  SIDE_SWITCH_OFFER:'side_switch_offer',
  SIDE_SWITCHING:   'side_switching',
  VERDICT_LOADING:  'verdict_loading',
  VERDICT:          'verdict',
};

export const MODES = {
  standard:  { id: 'standard',  name: 'Standard Gym', icon: '🥊', desc: 'Classic adversarial sparring' },
  courtroom: { id: 'courtroom', name: 'Court Gym',     icon: '⚖️', desc: 'Legal argument with live judge ruling' },
  sales:     { id: 'sales',     name: 'Sales Gym',     icon: '💼', desc: 'Buyer personas & objection memory' },
};

export const SCORE_LABELS = {
  standard:  { logic: 'LOGIC',           evidence: 'EVIDENCE',    originality: 'ORIGINALITY' },
  courtroom: { logic: 'LEGAL REASONING', evidence: 'PRECEDENT',   originality: 'STRATEGY' },
  sales:     { logic: 'PITCH FLOW',      evidence: 'PROOF POINTS', originality: 'DIFFERENTIATION' },
};

export const AI_LABEL = {
  standard:  'GYM AI',
  courtroom: 'COUNSEL',
  sales:     'BUYER',
};

export const AI_MODELS = [
  { id: 'auto',   name: 'Auto (Free)',    badge: 'DEEPSEEK', desc: 'DeepSeek V4 Flash — free tier. Fast and capable.' },
  { id: 'claude', name: 'Claude Sonnet', badge: 'ANTHROPIC',  desc: 'Best structured reasoning. Recommended for Court & Sales Gym.' },
  { id: 'gpt4',   name: 'GPT-4o',        badge: 'OPENAI',     desc: 'Strong all-round performance. Reliable structured output.' },
  { id: 'gemini', name: 'Gemini Flash',  badge: 'GOOGLE',     desc: 'Fast with a large context window.' },
  { id: 'llama',  name: 'Llama 3.3 70B', badge: 'META',       desc: 'Open-weights model via OpenRouter.' },
];

const MAX_CLAIM_HP = 3;
const MAX_ROUNDS = 5;
const RESUME_KEY = 'arg_gym_session_v2';

const emptyScores = { logic: 0, evidence: 0, originality: 0 };
const hpFor = (claims) => claims.map(() => MAX_CLAIM_HP);
const flip = (s) => (s === 'for' ? 'against' : 'for');

function loadSaved() {
  try {
    const raw = localStorage.getItem(RESUME_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || s.phase !== PHASES.SPARRING || !Array.isArray(s.rounds) || s.rounds.length === 0) return null;
    if (Date.now() - (s.savedAt || 0) > 24 * 60 * 60 * 1000) return null;
    return s;
  } catch (_) { return null; }
}

export function useGym() {
  const [phase, setPhase]               = useState(PHASES.LANDING);
  const [mode, setMode]                 = useState('standard');
  const [model, setModel]               = useState('auto');
  const [topic, setTopic]               = useState('');
  const [stance, setStance]             = useState('for');
  const [difficulty, setDifficulty]     = useState('rigorous');
  const [scenario, setScenario]         = useState('');
  const [persona, setPersona]           = useState('skeptical_cfo');
  const [statement, setStatement]       = useState('');
  const [claims, setClaims]             = useState([]);
  const [claimSummary, setClaimSummary] = useState('');
  const [claimsHp, setClaimsHp]         = useState([]);
  const [messages, setMessages]         = useState([]);
  const [rounds, setRounds]             = useState([]);
  const [currentRound, setCurrentRound] = useState(0);
  const [userInput, setUserInput]       = useState('');
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');
  const [sideSwitch, setSideSwitch]     = useState(false);
  const [verdict, setVerdict]           = useState(null);
  const [runningScores, setRunningScores] = useState(emptyScores);
  const [eloResult, setEloResult]       = useState(null);
  const [streamingText, setStreamingText] = useState('');
  const [resumable, setResumable]       = useState(() => loadSaved());

  const messagesRef = useRef([]);
  messagesRef.current = messages;

  const auth = useAuth();
  const extractClaimsAction = useAction(api.llm.extractClaims);
  const argueAction         = useAction(api.llm.argue);
  const getVerdictAction    = useAction(api.llm.getVerdict);

  // ── Persist an in-progress debate so a refresh doesn't lose it ───────────
  useEffect(() => {
    if (phase === PHASES.SPARRING && rounds.length > 0) {
      try {
        localStorage.setItem(RESUME_KEY, JSON.stringify({
          phase, mode, model, topic, stance, difficulty, scenario, persona, statement,
          claims, claimSummary, claimsHp, messages, rounds, currentRound, sideSwitch, runningScores,
          savedAt: Date.now(),
        }));
      } catch (_) {}
    } else if (phase === PHASES.VERDICT || phase === PHASES.LANDING) {
      try { localStorage.removeItem(RESUME_KEY); } catch (_) {}
    }
  }, [phase, rounds, claimsHp, messages, sideSwitch]); // eslint-disable-line react-hooks/exhaustive-deps

  const resume = useCallback(() => {
    const s = resumable;
    if (!s) return;
    setMode(s.mode); setModel(s.model); setTopic(s.topic); setStance(s.stance); setDifficulty(s.difficulty);
    setScenario(s.scenario || ''); setPersona(s.persona || 'skeptical_cfo'); setStatement(s.statement || '');
    setClaims(s.claims); setClaimSummary(s.claimSummary || ''); setClaimsHp(s.claimsHp);
    setMessages(s.messages); setRounds(s.rounds); setCurrentRound(s.currentRound);
    setSideSwitch(!!s.sideSwitch); setRunningScores(s.runningScores || emptyScores);
    setError(''); setResumable(null);
    setPhase(PHASES.SPARRING);
  }, [resumable]);

  const discardResume = useCallback(() => {
    try { localStorage.removeItem(RESUME_KEY); } catch (_) {}
    setResumable(null);
  }, []);

  const computeRunning = (roundsArr) => {
    const scored = roundsArr.filter(r => r.scores);
    if (!scored.length) return emptyScores;
    const avg = (key) => Math.round(scored.reduce((s, r) => s + (r.scores[key] || 0), 0) / scored.length * 10);
    return { logic: avg('logic'), evidence: avg('evidence'), originality: avg('originality') };
  };

  // ── One argue turn: stream first, fall back to the non-streaming action ──
  const argueTurn = useCallback(async (msgs, opts) => {
    const body = {
      messages: msgs,
      topic: opts.topic, stance: opts.stance, difficulty: opts.difficulty,
      claims: opts.claims, mode: opts.mode, scenario: opts.scenario, persona: opts.persona, model,
    };
    setStreamingText('');
    try {
      const reader = await streamArgue(body, auth.token);
      let finalData = null;
      let streamed = '';
      let streamError = null;
      for await (const event of parseSSEStream(reader)) {
        if (event.done) finalData = event;
        else if (event.token) { streamed += event.token; setStreamingText(streamed); }
        else if (event.error) { streamError = event.error; break; }
      }
      setStreamingText('');
      if (streamError) throw new Error(streamError);
      if (!finalData || !finalData.argument) throw new Error('Empty reply from model');
      return finalData;
    } catch (err) {
      setStreamingText('');
      // Don't retry what will fail again.
      if (err instanceof StreamError && (err.status === 429 || err.status === 401)) throw err;
      try {
        return await argueAction(body);
      } catch (fallbackErr) {
        throw new Error(fallbackErr?.message || err?.message || 'AI failed to respond.');
      }
    }
  }, [model, auth.token, argueAction]);

  const applyTurn = (prevRounds, prevHp, roundNum, userArg, data) => {
    const round = {
      round: roundNum, userArg, aiArg: data.argument,
      scores: data.scores || null, claimHits: data.claimHits || null, judgeRuling: data.judgeRuling || null,
    };
    const newRounds = [...prevRounds, round];
    const newHp = prevHp.map((hp, i) => (data.claimHits?.[i] ? Math.max(0, hp - 1) : hp));
    setRounds(newRounds);
    setCurrentRound(roundNum);
    setClaimsHp(newHp);
    setRunningScores(computeRunning(newRounds));
    return { newRounds, newHp };
  };

  const fetchVerdict = useCallback(async (msgs, currentStance) => {
    const finalMsgs = msgs || messagesRef.current;
    setPhase(PHASES.VERDICT_LOADING);
    setError('');
    try {
      const data = await getVerdictAction({
        messages: finalMsgs, topic, stance: currentStance || stance, difficulty,
        claims, sideSwitch, mode, scenario, persona, model,
      });
      setVerdict(data);
      setEloResult(data.eloResult || null);
      setPhase(PHASES.VERDICT);
    } catch (e) {
      setError(e.message || 'Failed to generate verdict.');
      setPhase(PHASES.SPARRING);
    }
  }, [topic, stance, difficulty, claims, sideSwitch, mode, scenario, persona, model, getVerdictAction]);

  const startDebate = useCallback((selectedTopic) => {
    setTopic(selectedTopic || topic);
    setPhase(PHASES.STATEMENT);
    setError('');
  }, [topic]);

  const submitStatement = useCallback(async () => {
    if (!statement.trim()) return;
    setPhase(PHASES.EXTRACTING);
    setError('');
    try {
      const data = await extractClaimsAction({ statement, topic, stance, difficulty, mode, scenario, persona, model });
      setClaims(data.claims);
      setClaimSummary(data.summary);
      setClaimsHp(hpFor(data.claims));
      setPhase(PHASES.CLAIMS_CONFIRM);
    } catch (e) {
      setError(e.message || 'Failed to process your argument.');
      setPhase(PHASES.STATEMENT);
    }
  }, [statement, topic, stance, difficulty, mode, scenario, persona, model, extractClaimsAction]);

  const confirmClaims = useCallback(async () => {
    setPhase(PHASES.SPARRING);
    setLoading(true);
    setError('');
    const newMessages = [{ role: 'user', content: `My opening argument: ${statement}` }];
    setMessages(newMessages);
    try {
      const data = await argueTurn(newMessages, { topic, stance, difficulty, claims, mode, scenario, persona });
      const updated = [...newMessages, { role: 'assistant', content: data.argument }];
      setMessages(updated);
      const { newHp } = applyTurn([], hpFor(claims), 1, statement, data);
      if (newHp.length && newHp.every(hp => hp === 0)) await fetchVerdict(updated, stance);
    } catch (e) {
      setError(e.message || 'AI failed to respond. Try again.');
      setMessages([]);
      setPhase(PHASES.CLAIMS_CONFIRM);
    }
    setLoading(false);
  }, [statement, topic, stance, difficulty, claims, mode, scenario, persona, fetchVerdict, argueTurn]);

  const submitRound = useCallback(async () => {
    if (!userInput.trim() || loading) return;
    const nextRound = currentRound + 1;
    const text = userInput;
    setLoading(true);
    setError('');
    const newMessages = [...messages, { role: 'user', content: text }];
    setMessages(newMessages);
    setUserInput('');
    try {
      const data = await argueTurn(newMessages, { topic, stance, difficulty, claims, mode, scenario, persona });
      const updated = [...newMessages, { role: 'assistant', content: data.argument }];
      setMessages(updated);
      const { newHp } = applyTurn(rounds, claimsHp, nextRound, text, data);

      if (newHp.length && newHp.every(hp => hp === 0)) {
        await fetchVerdict(updated, stance);
      } else if (nextRound >= MAX_ROUNDS) {
        await fetchVerdict(updated, stance);
      } else if (nextRound >= 3 && !sideSwitch && mode !== 'courtroom') {
        setPhase(PHASES.SIDE_SWITCH_OFFER);
      }
    } catch (e) {
      // Put the user's text back so nothing is lost.
      setMessages(messages);
      setUserInput(text);
      setError(e.message || 'AI failed to respond. Try again.');
    }
    setLoading(false);
  }, [userInput, loading, messages, currentRound, rounds, claimsHp, topic, stance, difficulty, claims, sideSwitch, mode, scenario, persona, fetchVerdict, argueTurn]);

  const declineSideSwitch = useCallback(() => setPhase(PHASES.SPARRING), []);

  const acceptSideSwitch = useCallback(async () => {
    const newStance = flip(stance);
    setPhase(PHASES.SIDE_SWITCHING);
    setLoading(true);
    setError('');
    const switchText = `[SIDE SWITCH] I will now argue the OPPOSITE position. New stance: ${newStance}. You now defend my original position.`;
    const newMessages = [...messages, { role: 'user', content: switchText }];
    setMessages(newMessages);
    try {
      const data = await argueTurn(newMessages, { topic, stance: newStance, difficulty, claims, mode, scenario, persona });
      const updated = [...newMessages, { role: 'assistant', content: data.argument }];
      setMessages(updated);
      setStance(newStance);
      setSideSwitch(true);
      // The switch counts as a round so the reply is visible in the feed.
      applyTurn(rounds, claimsHp, currentRound + 1, 'Switched sides — now arguing ' + newStance.toUpperCase(), data);
      setPhase(PHASES.SPARRING);
    } catch (e) {
      setMessages(messages);
      setError(e.message || 'Side switch failed. Try again.');
      setPhase(PHASES.SIDE_SWITCH_OFFER);
    }
    setLoading(false);
  }, [messages, rounds, claimsHp, currentRound, topic, stance, difficulty, claims, mode, scenario, persona, argueTurn]);

  const endEarly = useCallback(() => fetchVerdict(undefined, stance), [fetchVerdict, stance]);

  const reset = useCallback(() => {
    setPhase(PHASES.LANDING);
    setMode('standard'); setModel('auto'); setTopic(''); setStance('for'); setDifficulty('rigorous');
    setScenario(''); setPersona('skeptical_cfo');
    setStatement(''); setClaims([]); setClaimSummary(''); setClaimsHp([]);
    setMessages([]); setRounds([]); setCurrentRound(0);
    setUserInput(''); setLoading(false); setError('');
    setSideSwitch(false); setVerdict(null); setEloResult(null);
    setRunningScores(emptyScores);
    setStreamingText('');
    try { localStorage.removeItem(RESUME_KEY); } catch (_) {}
    setResumable(null);
  }, []);

  return {
    phase, mode, setMode, model, setModel, topic, setTopic, stance, setStance,
    difficulty, setDifficulty, scenario, setScenario, persona, setPersona,
    statement, setStatement, claims, claimSummary, claimsHp, MAX_CLAIM_HP,
    messages, rounds, currentRound, userInput, setUserInput,
    loading, error, sideSwitch, verdict, runningScores,
    eloResult, MAX_ROUNDS, streamingText,
    resumable, resume, discardResume,
    startDebate, submitStatement, confirmClaims, submitRound,
    declineSideSwitch, acceptSideSwitch, endEarly, reset,
  };
}
