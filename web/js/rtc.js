// WebRTC helpers shared by the host and the viewer.

/**
 * Wraps an RTCPeerConnection with trickle-ICE plumbing.
 * `sendSignal(data)` is called with {sdp} / {candidate} objects to relay.
 */
export class Peer {
  /** @param {{relayOnly?: boolean}} opts  relayOnly: use only TURN (for testing the relay) */
  constructor(iceServers, sendSignal, { relayOnly = false } = {}) {
    this.pc = new RTCPeerConnection({ iceServers: iceServers || [], iceTransportPolicy: relayOnly ? 'relay' : 'all' });
    this.sendSignal = sendSignal;
    this.pendingCandidates = [];
    this.pc.onicecandidate = (ev) => {
      if (ev.candidate) this.sendSignal({ candidate: ev.candidate.toJSON() });
    };
  }

  async createOffer() {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.sendSignal({ sdp: this.pc.localDescription.toJSON() });
  }

  /** Handle a relayed {sdp} or {candidate} message. Answers offers automatically. */
  async handleSignal(data) {
    if (data.sdp) {
      await this.pc.setRemoteDescription(data.sdp);
      for (const c of this.pendingCandidates.splice(0)) {
        await this.pc.addIceCandidate(c).catch((err) => console.warn('[rtc] bad candidate', err));
      }
      if (data.sdp.type === 'offer') {
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.sendSignal({ sdp: this.pc.localDescription.toJSON() });
      }
    } else if (data.candidate) {
      if (!this.pc.remoteDescription) this.pendingCandidates.push(data.candidate);
      else await this.pc.addIceCandidate(data.candidate).catch((err) => console.warn('[rtc] bad candidate', err));
    }
  }

  close() {
    try {
      this.pc.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Reads a compact summary of the connection: round-trip time, whether the
 * path is direct or relayed through TURN, and incoming video size/fps.
 */
export async function readStats(pc) {
  const report = await pc.getStats();
  const out = { rttMs: null, route: null, width: null, height: null, fps: null };
  let pair = null;
  report.forEach((s) => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    report.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = pair || s;
    });
  }
  if (pair) {
    if (typeof pair.currentRoundTripTime === 'number') out.rttMs = Math.round(pair.currentRoundTripTime * 1000);
    const local = report.get(pair.localCandidateId);
    const remote = report.get(pair.remoteCandidateId);
    const relayed = (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay');
    out.route = relayed ? 'relayed' : 'direct';
  }
  report.forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') {
      out.width = s.frameWidth ?? null;
      out.height = s.frameHeight ?? null;
      out.fps = s.framesPerSecond != null ? Math.round(s.framesPerSecond) : null;
    }
  });
  return out;
}
