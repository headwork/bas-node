const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * 배포 상태 기록 + 실행 락.
 *
 * 젠킨스가 단계를 나눠 부르면(`--only`) 매번 새 프로세스라 메모리 컨텍스트가 끊긴다.
 * `deploy_key` 로 묶어 파일에 남겨야 `changed_static_only` 같은 판정이 다음 단계로 넘어간다.
 * 넘기지 않으면 값이 undefined 가 되고, `unless:` 가 조용히 통과해 전체 빌드가 돈다 — 에러 없이.
 *
 * 락은 상태 JSON 과 **다른 파일**이다. JSON 을 읽고-고치고-쓰는 것은 원자적이지 않아서
 * 두 프로세스가 동시에 "잠기지 않음"을 읽을 수 있다. 락은 O_EXCL(`wx`) 로만 잡는다.
 */

// 단계 사이로 넘길 변수. 전체를 저장하지 않는다 — 자격증명이 섞여 들어가기 때문이다.
const CARRY_KEYS = [
  'git_from', 'git_to', 'has_changes', 'changed_count', 'changed_commit_count', 'changed_static_only',
  'archive_path', 'artifact_path',
  // 라이브를 이미 백업으로 치웠는가. 그룹을 나눠 부르면 프로세스가 새로 뜨는데,
  // 이월하지 않으면 앞 그룹에서 스왑까지 끝낸 배포가 뒤 그룹의 실패로 롤백되지 않는다.
  'rollback_armed',
  // 되돌릴 대상을 고르려면 라이브 경로·원격 여부도 함께 있어야 한다.
  // (되돌릴 **원본**은 아래 `release_zip` 이다. 폴더 백업은 더 만들지 않는다.)
  'web_deploy_path', 'deploy_remote', 'host', 'port',
  // 웹서버 제어에 필요한 값들. `iis_site` 는 구명이고 지금 이름은 `web_server_name` 이다 —
  // **둘 다 이월한다.** 기존 yaml 이 수정 없이 돌아야 하고(#P002-REQ5), 새 yaml 도
  // 그룹을 나눠 부를 때 이름을 잃으면 안 된다.
  'iis_site', 'web_server_name', 'web_server_type', 'web_server_pool', 'script_dir',
  // 이번 배포가 웹서버를 (다시) 띄웠는가. health_check 의 `if:` 가 읽는다 —
  // 재시작이 없었으면 확인할 것도 없다(정적 배포).
  'server_restarted',
  // 확정 단계와 롤백이 읽는 값들 (#P202609_003).
  //   release_zip    확정된 빌드 zip. **롤백의 유일한 원본이다**
  //   release_source 확정 전의 올린 zip · release_stamp 이 배포의 스탬프(네 이름을 묶는 축)
  //   org_path       스왑으로 밀려난 옛 라이브 (헬스체크 실패 시 역스왑 대상)
  //   staged_path    copy 모드의 임시폴더 (확정 때 지운다)
  //   deploy_mode_used  어느 방식으로 배포됐나 — 되돌리는 방법이 갈린다
  'release_zip', 'release_source', 'release_stamp',
  'org_path', 'staged_path', 'preserve_backup', 'deploy_mode_used',
  // 확정 zip 이 모이는 자리를 롤백이 찾으려면 필요하다.
  //   backup_dir  이번 배포가 **실제로 쓴** 백업 폴더(`backup_root\<웹서버이름>`).
  //               확정이 다시 구하면 해석이 갈려 백업을 뜬 자리와 정리하는 자리가 달라진다.
  'backup_root', 'backup_dir'
];

const MAX_CHANGED_FILES = 500;
const MAX_CHANGED_COMMITS = 300;

class DeployState {
  /**
   * @param statePath   이 환경의 상태 파일. **환경마다 따로다** — 아래 참고
   * @param legacyPath  환경을 가르기 전의 공용 상태 파일. 이 환경 파일이 아직 없을 때만 읽는다
   * @param environment 공용 파일에서 이 환경의 기록만 골라 올 때 쓴다
   *
   * ⚠️ 상태 파일은 환경별이어야 한다. 락은 환경별이라 qa·prod 가 동시에 돌 수 있는데,
   *    파일이 하나면 둘이 같은 JSON 을 읽고-고치고-쓴다. 나중에 쓴 쪽이 먼저 쓴 쪽의
   *    기록(성공 표시·백업 경로)을 **에러 없이** 지운다. 이력은 롤백 후보이자
   *    다음 배포의 비교 기준이라, 지워지면 둘 다 틀어진다.
   */
  constructor({ statePath, lockPath, keep = 10, ttlMinutes = 60, legacyPath = null, environment = null }) {
    this.statePath = statePath;
    this.lockPath = lockPath;
    this.keep = keep;
    this.ttlMs = ttlMinutes * 60 * 1000;
    this.legacyPath = legacyPath;
    this.environment = environment;
  }

  // ---------------------------------------------------------------- 파일 입출력

  load() {
    if (!fs.existsSync(this.statePath)) return this.#loadLegacy();
    try {
      const doc = JSON.parse(fs.readFileSync(this.statePath, 'utf8').replace(/^﻿/, ''));
      if (!Array.isArray(doc.runs)) doc.runs = [];
      return doc;
    } catch (err) {
      // 깨진 상태파일을 조용히 빈 것으로 취급하면 진행 이력이 사라진 채 새로 시작한다.
      throw new Error(`상태 파일이 올바른 JSON 이 아닙니다: ${this.statePath} - ${err.message}`);
    }
  }

  /**
   * 환경별 파일이 생기기 전의 공용 파일에서 이 환경의 기록만 가져온다.
   * 첫 저장 때 환경 파일로 옮겨지고, 그 뒤로는 공용 파일을 읽지 않는다 (공용 파일은 건드리지 않는다).
   * 버리면 롤백 후보와 비교 기준이 한꺼번에 사라져 첫 배포가 전체 배포가 된다.
   */
  #loadLegacy() {
    const empty = { version: 1, runs: [] };
    if (!this.legacyPath || !this.environment || !fs.existsSync(this.legacyPath)) return empty;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(this.legacyPath, 'utf8').replace(/^﻿/, ''));
    } catch {
      return empty;   // 옛 파일이 깨졌으면 이관하지 않는다. 새 파일은 새로 시작한다
    }
    const runs = Array.isArray(doc.runs) ? doc.runs.filter(r => r.environment === this.environment) : [];
    return { version: 1, runs };
  }

  save(doc) {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    // 도중에 죽어도 반쪽 파일이 남지 않도록 임시파일에 쓰고 바꿔친다.
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
    fs.renameSync(tmp, this.statePath);
  }

  // ---------------------------------------------------------------- 실행 기록

  /** 키로 실행을 찾는다. 없으면 null. */
  find(key) {
    return this.load().runs.find(r => r.key === key) || null;
  }

  /**
   * 실행을 시작하거나 이어받는다.
   * @returns {{ run: object, resumed: boolean }}
   */
  begin({ key, yamlPath, environment, project }) {
    const doc = this.load();
    let run = doc.runs.find(r => r.key === key);
    const resumed = !!run;

    if (run) {
      if (run.environment !== environment) {
        // 다른 환경의 상태를 이어받으면 QA 판정으로 PROD 를 배포하게 된다.
        throw new Error(
          `상태의 environment 가 다릅니다: 기록='${run.environment}' 요청='${environment}' (key=${key})`
        );
      }
      run.updated_at = new Date().toISOString();
      run.status = 'running';
    } else {
      run = {
        key,
        yaml: path.basename(yamlPath),
        project: project || null,
        environment,
        status: 'running',
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        groups: {},
        variables: {},
        changed_files: [],
        changed_files_truncated: 0,
        changed_commits: [],
        changed_commits_truncated: 0,
        reverted_commits: [],
        announced: false,
        announced_channels: {},
        cancel_requested: false
      };
      doc.runs.unshift(run);
    }

    this.#prune(doc);
    this.save(doc);
    return { run, resumed };
  }

  /** 스테이지가 만든 값 중 넘겨야 할 것만 추린다. */
  carry(variables) {
    const out = {};
    for (const k of CARRY_KEYS) {
      if (variables[k] !== undefined) out[k] = variables[k];
    }
    return out;
  }

  /** 그룹 실행 결과와 이월 변수를 기록한다. */
  recordGroup(key, group, { status, error, elapsedMs, variables, changedFiles, changedCommits, revertedCommits }) {
    this.#update(key, run => {
      run.groups[group] = {
        status,
        at: new Date().toISOString(),
        elapsed_ms: elapsedMs,
        ...(error ? { error: String(error).slice(0, 500) } : {})
      };
      if (variables) run.variables = { ...run.variables, ...this.carry(variables) };
      if (Array.isArray(changedFiles)) {
        run.changed_files = changedFiles.slice(0, MAX_CHANGED_FILES);
        run.changed_files_truncated = Math.max(0, changedFiles.length - MAX_CHANGED_FILES);
      }
      if (Array.isArray(changedCommits)) {
        // body 는 Revert 판정에만 쓰고 남기지 않는다 — 본문까지 담으면 상태 파일이 부푼다.
        run.changed_commits = changedCommits
          .slice(0, MAX_CHANGED_COMMITS)
          .map(({ sha, short, author, date, subject }) => ({ sha, short, author, date, subject }));
        run.changed_commits_truncated = Math.max(0, changedCommits.length - MAX_CHANGED_COMMITS);
      }
      if (Array.isArray(revertedCommits)) {
        run.reverted_commits = revertedCommits;
      }
    });
  }

  finish(key, status, error) {
    this.#update(key, run => {
      run.status = status;
      if (error) run.error = String(error).slice(0, 500);
      run.finished_at = new Date().toISOString();
    });
  }

  /**
   * 공지 발송 여부를 채널별로 확인한다.
   * channel 을 생략하면 옛 단일 표식(announced)을 본다.
   * 옛 상태 파일(announced_channels 없음)의 announced:true 는 텔레그램 완료로 해석한다.
   */
  isAnnounced(key, channel) {
    const run = this.find(key);
    if (!run) return false;
    if (!channel) return Boolean(run.announced);
    if (run.announced_channels && typeof run.announced_channels === 'object') {
      return Boolean(run.announced_channels[channel]);
    }
    return channel === 'telegram' ? Boolean(run.announced) : false;
  }

  /**
   * 공지를 보냈다고 표시한다.
   *
   * 젠킨스는 그룹마다 프로세스를 새로 띄우므로(`--only`) 같은 실행을 여러 번
   * 종료 처리하게 된다. 이 표식이 없으면 배포 한 번에 공지가 여러 번 나간다.
   * 채널(`telegram` · `mail`)을 나눠 기록해야 한 채널 완료가 다른 채널을 막지 않는다.
   *
   * ⚠️ **보관 규칙에는 다시 엮지 않는다.** 예전에 `announced === false` 인 실행을
   *    무조건 남기는 조건이 있었는데, 이 값을 true 로 만드는 코드가 없어서
   *    아무것도 정리되지 않았다(2026-09-01 확인). 그 조건은 걷어낸 상태다.
   */
  markAnnounced(key, channel) {
    this.#update(key, run => {
      run.announced = true;
      if (channel) {
        if (!run.announced_channels || typeof run.announced_channels !== 'object') {
          run.announced_channels = {};
        }
        run.announced_channels[channel] = true;
      }
    });
  }

  /**
   * 확정 빌드가 있는 성공 배포만 — 최신순. (#P202609_003)
   *
   * **되돌릴 곳은 이것뿐이다.** `--rollback=N` 의 N 은 이 목록의 순번이고
   * (1 = 직전 확정 배포), `--dry-run` 이 보여 주는 목록도 같은 것이어야 한다 —
   * 세는 곳과 고르는 곳이 다르면 N 이 가리키는 판이 달라진다.
   *
   * 폴더 백업 시절 이력(zip 없음)은 걸리지 않는다. 없는 것을 있다고 하면
   * 되돌릴 수 없는 상태에서 라이브를 덮는다. 후보가 0 건인 것은 고장이 아니라
   * **아직 확정된 배포가 없다**는 사실이고, 고르는 쪽이 그렇게 말한다.
   */
  releaseCandidates(environment) {
    return this.load().runs.filter(r =>
      r.status === 'success' &&
      r.environment === environment &&
      r.variables && r.variables.release_zip
    );
  }

  /**
   * 이 환경 라이브에 올라가 있는 커밋 — **마지막 성공 배포의 `git_to`**.
   *
   * 다음 배포의 비교 기준이다. 작업 폴더의 HEAD 를 쓰면 안 된다 — 실패한 배포도
   * 폴더는 옮겨 놓고, 다른 실행이 같은 폴더를 쓰기도 한다. 그러면 올라가지 않은 변경이
   * 차이에서 빠지고, 바뀐 파일만 복사하는 정적 배포에서는 **영영 안 올라간다.**
   * 이력을 기준으로 하면 실패한 배포의 변경은 다음 배포에 누적되어 함께 나간다.
   *
   * 강제 롤백이 더 최근이면 null 이다. 라이브가 옛 백업으로 돌아가 있어서
   * 이력의 커밋이 라이브를 설명하지 못한다 — 다음 배포는 전체 배포여야 한다.
   *
   * @returns {{ commit: string|null, key?: string, why?: string }}
   */
  lastDeployedCommit(environment) {
    for (const r of this.load().runs) {   // 최신순 (begin 이 앞에 넣는다)
      if (r.environment !== environment) continue;
      if (r.status === 'rolled_back') {
        return { commit: null, why: `강제 롤백(${r.key}) 이후 첫 배포` };
      }
      if (r.status === 'success' && r.variables && r.variables.git_to) {
        return { commit: r.variables.git_to, key: r.key };
      }
    }
    return { commit: null, why: '이 환경의 성공 배포 이력이 없음' };
  }

  /**
   * 강제 롤백(`--rollback=N`)이 성공했음을 남긴다. 다음 배포를 전체 배포로 돌리는 표식이다.
   *
   * 상태를 `success` 로 두지 않는다 — 롤백 후보 목록이 성공 배포를 고르므로,
   * 그렇게 적으면 롤백 기록이 후보로 섞인다.
   */
  recordRollback({ key, environment, lastDeploy }) {
    const doc = this.load();
    const now = new Date().toISOString();
    doc.runs.unshift({
      key,
      kind: 'rollback',
      environment,
      status: 'rolled_back',
      last_deploy: lastDeploy || null,
      started_at: now,
      updated_at: now,
      finished_at: now,
      groups: {},
      variables: {}
    });
    this.#prune(doc);
    this.save(doc);
  }

  /** 백업이 롤백에 쓰여 사라졌음을 표시한다. */
  markBackupConsumed(key) {
    this.#update(key, run => { run.backup_consumed = true; });
  }

  requestCancel(key) {
    let found = false;
    this.#update(key, run => { run.cancel_requested = true; found = true; });
    return found;
  }

  isCancelRequested(key) {
    const run = this.find(key);
    return !!(run && run.cancel_requested);
  }

  #update(key, fn) {
    const doc = this.load();
    const run = doc.runs.find(r => r.key === key);
    if (!run) return;
    fn(run);
    run.updated_at = new Date().toISOString();
    this.save(doc);
  }

  /**
   * 이력을 줄인다. **성공 이력은 환경별로 센다.**
   *
   *   성공  : 환경마다 keep 건 (이게 롤백 후보 목록이다)
   *   실패  : 환경마다 keep 건 (원인 분석용)
   *   진행중: 개수와 무관하게 남긴다
   *
   * 예전에는 `announced === false` 인 실행을 무조건 남겼는데, **`announced` 를 true 로
   * 만드는 코드가 어디에도 없어서**(2026-09-01 확인) 사실상 아무것도 지워지지 않았다.
   * 죽은 조건이 보관 규칙을 통째로 무력화한 자리다 — 그래서 걷어냈다.
   *
   * 환경별로 세는 이유: dev 배포가 잦아서 전체 개수로 자르면 qa·prod 이력이 밀려난다.
   */
  #prune(doc) {
    const counters = new Map();   // `${environment}:${bucket}` -> 개수
    const kept = [];

    for (const r of doc.runs) {
      if (r.status === 'running') { kept.push(r); continue; }

      // 강제 롤백 기록은 따로 센다. 실패 기록과 섞이면 실패가 쌓일 때 밀려나고,
      // 그러면 롤백 이전의 성공 배포가 다시 비교 기준이 된다 — 라이브와 안 맞는 기준이다.
      const bucket = r.status === 'success' ? 'success'
        : r.status === 'rolled_back' ? 'rollback' : 'other';
      const slot = `${r.environment}:${bucket}`;
      const used = counters.get(slot) || 0;
      if (used < this.keep) {
        counters.set(slot, used + 1);
        kept.push(r);
      }
    }

    doc.runs = kept;
  }

  // ---------------------------------------------------------------- 락

  readLock() {
    if (!fs.existsSync(this.lockPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
    } catch {
      return { corrupt: true };
    }
  }

  /**
   * 락을 잡는다. 같은 deploy_key 면 재진입으로 통과한다(그룹을 나눠 부르기 때문).
   * @returns {{ acquired: boolean, reentered: boolean }}
   */
  acquireLock({ key, stage, force = false }) {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });

    const holder = this.readLock();
    if (holder && !holder.corrupt && holder.deploy_key === key) {
      this.#writeLock({ key, stage, acquired_at: holder.acquired_at });
      return { acquired: true, reentered: true };
    }

    if (holder && !force) {
      const reason = this.#staleReason(holder);
      if (!reason) {
        throw new Error(
          `다른 배포가 진행 중입니다.\n` +
          `  key   : ${holder.deploy_key}\n` +
          `  host  : ${holder.host}  pid: ${holder.pid}\n` +
          `  시작  : ${holder.acquired_at}  (stage: ${holder.stage || '-'})\n` +
          `  락파일: ${this.lockPath}\n` +
          `  정말 풀어야 하면 --force-unlock 을 씁니다.`
        );
      }
      console.log(`[lock] 죽은 락으로 판단해 해제합니다 - ${reason}`);
      console.log(`[lock]   이전 보유자: key=${holder.deploy_key} host=${holder.host} pid=${holder.pid}`);
    }

    try { fs.unlinkSync(this.lockPath); } catch { /* 없으면 그만 */ }
    this.#writeLock({ key, stage, acquired_at: new Date().toISOString(), exclusive: true });
    return { acquired: true, reentered: false };
  }

  /**
   * 자동 해제해도 되는 락인지. 해제 가능하면 사유 문자열, 아니면 null.
   *
   * ⚠️ 보유 프로세스의 생존으로 판단하면 안 된다. 그룹을 나눠 부르면
   * (`--only`) 그룹 **사이에는 프로세스가 없다** — 락이 의도적으로 유지되는
   * 바로 그 구간이다. pid 로 판정하면 매번 남의 락을 깬다.
   *
   * 락의 주인은 프로세스가 아니라 **실행(run)** 이다. 상태 파일이 정본이다.
   * TTL 은 해제 조건이 아니라 사람에게 알리는 기준으로만 쓴다.
   */
  #staleReason(holder) {
    if (holder.corrupt) return '락 파일을 읽을 수 없음';
    if (!holder.deploy_key) return '락에 deploy_key 가 없음';

    const run = this.find(holder.deploy_key);
    if (!run) return `보유 키의 실행 기록이 없음 (${holder.deploy_key})`;
    if (run.status !== 'running') return `보유 실행이 이미 '${run.status}' 로 끝남`;

    const age = Date.now() - Date.parse(holder.acquired_at || 0);
    if (Number.isFinite(age) && age > this.ttlMs) {
      const min = Math.round(age / 60000);
      console.log(`[lock] 락이 ${min}분째 유지되고 있습니다. 멈춘 배포라면 --force-unlock 을 쓰십시오.`);
    }
    return null;
  }

  #writeLock({ key, stage, acquired_at, exclusive = false }) {
    const body = JSON.stringify({
      deploy_key: key,
      pid: process.pid,
      host: os.hostname(),
      user: os.userInfo().username,
      acquired_at: acquired_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
      stage: stage || null
    }, null, 2);

    if (exclusive) {
      // O_EXCL. 이미 있으면 EEXIST 로 실패한다 — 이것이 원자성의 근거다.
      const fd = fs.openSync(this.lockPath, 'wx');
      try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
    } else {
      fs.writeFileSync(this.lockPath, body, 'utf8');
    }
  }

  releaseLock(key, { force = false } = {}) {
    const holder = this.readLock();
    if (!holder) return false;
    if (!force && !holder.corrupt && holder.deploy_key !== key) {
      throw new Error(`다른 실행의 락입니다 (보유: ${holder.deploy_key}). --force-unlock 이 필요합니다.`);
    }
    fs.unlinkSync(this.lockPath);
    return true;
  }
}

/** 젠킨스가 키를 안 넘길 때 쓰는 사람용 키. */
function generateKey(environment) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const rand = Math.random().toString(16).slice(2, 6);
  return `${environment}-${stamp}-${rand}`;
}

module.exports = { DeployState, generateKey, CARRY_KEYS };
