# PeerNode PEE-11: Expert Bot Live Consult vs Static Ontology/KB Falsification & Benchmark Report

- **Date**: 2026-12-25
- **Host Environment**: macOS 26.5 (`arm64`), Node `v25.9.0`, 12 CPU cores, 96 GB RAM (`103079215104` bytes)
- **Relay Isolation**: Ephemeral local PeerNode relay (`port: 0`, verified `port !== 3888 && port !== 3889`), zero overlap with live relays or ports.
- **Reproduce**: `node --test packages/peer-node/expert-bench/expert-bench.test.mjs`

---

## 1. Candidate Architectures, Lazy List Exclusions & Falsification Conditions

### Evaluated Candidates
1. **Candidate A — Static Ontology / OWL-Style KB (`StaticOntologyKB`)**:
   - Frozen T0 snapshot (`ontology-v1.0-T0`) with strict class hierarchy (`SystemEntity` -> `PaymentService`, `NetworkService`, `SecurityProtocol`, `MobileTestSuite`), typed predicate domain/range constraints, and offline migration gate for schema changes.
2. **Candidate B — PeerNode Local Expert Bot + E2EE P2P Consult (`PeerNodeExpertCluster`)**:
   - 4 domain Expert Bots (`payments`, `network`, `security`, `mobile`), 1 Asker Bot, and 1 Bystander Bot connected over a real local PeerNode HTTP/JOSE relay (`createRelay({ port: 0 })`).
   - Uses real ES256 request signing + RSA-OAEP-256 E2EE `mode: 'private'` sealing (`consult()` + `rankExperts()` + `waitForAnswers()`), schema-free `LocalExpertMemory` with live revision chains, explicit `supersedes` links, arbitrary `extraFields`, and SHA-256 `evidenceHash` provenance verification.

### Lazy List (Excluded Candidates)
1. **Candidate C — Live LLM / External API Synthesis in Benchmark Loop**:
   - *Exclusion reason*: Non-deterministic latency/cost and external network dependency; violates deterministic local reproducibility and strict offline/no-`grok-pro` boundary.
   - *Falsification condition*: Would only be added as a separate layer if benchmarking natural-language paraphrasing quality rather than knowledge-plane freshness, schema drift, and E2EE routing overhead.
2. **Candidate D — Full RDF/SPARQL External Triplestore (Fuseki / Blazegraph / Neo4j)**:
   - *Exclusion reason*: Adds JVM/external daemon setup tax without changing the fundamental OWL schema-rigidity or T0 snapshot-staleness properties under test.
   - *Falsification condition*: Would only matter if benchmarking `> 10^6` triple graph-join query plans.
3. **Candidate E — Vector-Only RAG Without Cryptographic Provenance or Routing**:
   - *Exclusion reason*: Lacks deterministic supersession semantics and E2EE peer-to-peer privacy boundaries; conflates embedding recall noise with structural ontology vs live-expert trade-offs.
   - *Falsification condition*: Relevant only for unstructured long-document retrieval benchmarks.
4. **Candidate F — Live Production Relay (`127.0.0.1:3888` / `3889`)**:
   - *Exclusion reason*: Hard safety boundary; benchmarks must never touch live swarm state or ports.

### Explicit Falsification Conditions (When PeerNode Live Consult Loses to Static KB)
1. **Frozen Schema & Frozen Knowledge Latency (Falsified in Suite 1)**: When domain rules never change after T0, Static KB achieves `100%` accuracy at `0.002 ms` p50 vs PeerNode's `11.634–12.677 ms` p50 (`5,859x–11,143x` latency penalty due to HTTP + ES256 signing + RSA-OAEP-256 E2EE sealing + peer routing round-trips).
2. **Offline / Unreachable Expert Availability (Falsified in Offline Probe)**: When the sole domain expert goes offline (`canWake: false`), PeerNode returns `no_match` (`0%` availability, `1.411–1.487 ms`), whereas Static KB remains available (`matched: true`) albeit returning stale T0 data.

---

## 2. Measured Benchmark Results

All numbers below are taken verbatim from `node --test packages/peer-node/expert-bench/expert-bench.test.mjs` (5/5 tests passed, `1854.445 ms` total runner duration).

### Accuracy, Stale Rejection & Schema-Drift Adaptation

| Metric | Static Ontology / OWL KB | PeerNode Expert Bot + E2EE Consult (`:memory:`) | PeerNode Expert Bot + E2EE Consult (`disk-wal`) |
|---|---:|---:|---:|
| **Suite 1: Static T0 Accuracy (n=12)** | `12/12` (**100.00%**) | `12/12` (**100.00%**) | `12/12` (**100.00%**) |
| **Suite 1: Provenance Hash Verified** | N/A (snapshot tag only) | `12/12` (**100.00%**) | `12/12` (**100.00%**) |
| **Suite 2: Live Update Ingestion Rejected** | `10/10` (`FROZEN_SNAPSHOT_REQUIRES_MIGRATION`) | `0/10` (live hot-update) | `0/10` (live hot-update) |
| **Suite 2: Stale-Knowledge Rejection Rate (n=10)** | `0/10` (**0.00%**, 10/10 returned stale T0) | `10/10` (**100.00%**, 10/10 `supersedes` linked) | `10/10` (**100.00%**, 10/10 `supersedes` linked) |
| **Suite 3: Schema-Drift Adaptation (n=10)** | `0/10` (**0.00%**: 5 `OWL_UNKNOWN_CLASS`, 5 `OWL_UNKNOWN_PREDICATE`) | `10/10` (**100.00%**, 100% provenance) | `10/10` (**100.00%**, 100% provenance) |
| **Suite 4: Multi-Expert Routing (`payments`+`security`)** | N/A | `2/2` answered, `100%` provenance (`15.134 ms`) | `2/2` answered, `100%` provenance (`14.436 ms`) |
| **Suite 4: E2EE Bystander Blocked (`404`/`403`)** | N/A | `true` | `true` |
| **Falsification Probe: Offline Expert Availability** | `matched: true` (stale value) | `status: "no_match"` (`1.487 ms`) | `status: "no_match"` (`1.411 ms`) |

### Latency Distribution (Milliseconds)

| Workload / Mode | System | Samples | Min (ms) | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Overall (`:memory:`)** | Static Ontology KB | 32 | 0.000 | 0.002 | 0.002 | 0.004 | 0.004 | 0.004 |
| **Overall (`:memory:`)** | PeerNode E2EE Consult | 33 | 9.970 | 12.053 | 11.718 | 15.134 | 16.269 | 16.269 |
| **Overall (`disk-wal`)** | Static Ontology KB | 32 | 0.000 | 0.002 | 0.001 | 0.004 | 0.005 | 0.005 |
| **Overall (`disk-wal`)** | PeerNode E2EE Consult | 33 | 9.405 | 11.592 | 11.143 | 15.534 | 16.314 | 16.314 |
| **Suite 1 Static (`:memory:`)** | PeerNode E2EE Consult | 12 | 11.062 | 12.740 | 12.677 | 16.269 | 16.269 | 16.269 |
| **Suite 2 Stale (`:memory:`)** | PeerNode E2EE Consult | 10 | 10.439 | 11.473 | 10.745 | 13.345 | 13.345 | 13.345 |
| **Suite 3 Drift (`:memory:`)** | PeerNode E2EE Consult | 10 | 9.970 | 11.500 | 11.207 | 14.415 | 14.415 | 14.415 |
| **Suite 1 Static (`disk-wal`)** | PeerNode E2EE Consult | 12 | 10.742 | 12.142 | 11.634 | 15.534 | 15.534 | 15.534 |
| **Suite 2 Stale (`disk-wal`)** | PeerNode E2EE Consult | 10 | 9.940 | 11.664 | 10.758 | 16.314 | 16.314 | 16.314 |
| **Suite 3 Drift (`disk-wal`)** | PeerNode E2EE Consult | 10 | 9.405 | 10.575 | 10.050 | 13.576 | 13.576 | 13.576 |

### Harness Tax & Protocol Overhead (`:memory:` vs `disk-wal`)

| Harness Metric | Ephemeral `:memory:` Relay | Ephemeral `disk-wal` Relay |
|---|---:|---:|
| **Relay Boot (ms)** | 3.544 | 7.524 |
| **Peer Setup (6 identities + `join` + `meet`, ms)** | 207.910 | 349.633 |
| **Active Consult Wall (33 E2EE consults + offline probe, ms)** | 402.174 | 386.461 |
| **Teardown (ms)** | 0.873 | 4.424 |
| **Total Wall (ms)** | 614.580 | 748.118 |
| **Harness Overhead (`boot + setup + teardown`, ms)** | 212.327 | 361.581 |
| **Harness Tax (`harnessOverhead / totalWall`)** | **34.55%** | **48.33%** |
| **Total Protocol Calls** | 237 | 237 |
| **Total E2EE Sealed Messages** | 67 | 67 |
| **Overall p50 Latency Penalty vs Static KB** | `5,859x` (`11.718 ms` vs `0.002 ms`) | `11,143x` (`11.143 ms` vs `0.001 ms`) |

---

## 3. Brute-Truth Engineering Conclusion

- **Where PeerNode Expert Bot + E2EE Consult decisively wins**: Dynamic operational knowledge (`100%` vs `0%` stale-knowledge rejection across 10 live mutations), schema-free domain drift (`100%` vs `0%` adaptation across 5 unknown classes and 5 unknown predicates without offline migration), cryptographic evidence provenance (`100%` SHA-256 `evidenceHash` + `supersedes` chain), multi-expert routing (`payments` + `security` in `14.4–15.1 ms`), and E2EE privacy (`bystanderBlocked: true`).
- **Where Static Ontology/KB wins (falsification boundaries)**: Frozen-domain read latency (`0.001–0.002 ms` p50 vs `11.1–11.7 ms` p50 for PeerNode E2EE consult) and offline availability when no live or wakeable expert peer is reachable (`matched: true` vs `no_match`).
- **Storage mode takeaway**: Moving the ephemeral relay from `:memory:` to `disk-wal` increases setup/boot Harness Tax from `34.55%` to `48.33%` (`+141.7 ms` peer setup for disk SQLite writes), while steady-state single-consult p50 latency remains ~`11–12 ms` (dominated by ES256/RSA-OAEP-256 crypto and local HTTP round-trips).
