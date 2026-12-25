/**
 * Deterministic T0 Ontology + T1 Live Update + Schema Drift + Multi-Expert Workload.
 */
export function createDefaultOntologyAndWorkload() {
  const classes = {
    SystemEntity: null,
    NetworkService: 'SystemEntity',
    PaymentService: 'SystemEntity',
    MobileTestSuite: 'SystemEntity',
    SecurityProtocol: 'SystemEntity',
  }

  const predicates = {
    usesHeader: { domain: 'PaymentService', range: 'string' },
    maxTimeoutMs: { domain: 'SystemEntity', range: 'string' },
    tlsPolicy: { domain: 'SecurityProtocol', range: 'string' },
    canaryStrategy: { domain: 'NetworkService', range: 'string' },
    uiTestRunner: { domain: 'MobileTestSuite', range: 'string' },
    cipherSuite: { domain: 'SecurityProtocol', range: 'string' },
  }

  const t0Triples = [
    { subject: 'stripe-webhook', subjectClass: 'PaymentService', predicate: 'usesHeader', object: 'X-Stripe-Sig-V1', objectType: 'string', revision: 1 },
    { subject: 'alipay-callback', subjectClass: 'PaymentService', predicate: 'usesHeader', object: 'X-Alipay-RSA1', objectType: 'string', revision: 1 },
    { subject: 'checkout-api', subjectClass: 'PaymentService', predicate: 'maxTimeoutMs', object: '5000ms', objectType: 'string', revision: 1 },
    { subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'maxTimeoutMs', object: '3000ms', objectType: 'string', revision: 1 },
    { subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'canaryStrategy', object: '10%-static-weight', objectType: 'string', revision: 1 },
    { subject: 'mesh-gateway', subjectClass: 'NetworkService', predicate: 'canaryStrategy', object: 'header-route-v1', objectType: 'string', revision: 1 },
    { subject: 'peer-relay', subjectClass: 'SecurityProtocol', predicate: 'tlsPolicy', object: 'TLS1.2-fallback-allowed', objectType: 'string', revision: 1 },
    { subject: 'peer-relay', subjectClass: 'SecurityProtocol', predicate: 'cipherSuite', object: 'RSA-OAEP-256+ES256', objectType: 'string', revision: 1 },
    { subject: 'auth-token', subjectClass: 'SecurityProtocol', predicate: 'tlsPolicy', object: 'HS256-shared-secret', objectType: 'string', revision: 1 },
    { subject: 'tablet-grid', subjectClass: 'MobileTestSuite', predicate: 'uiTestRunner', object: 'Hypium-v3.2', objectType: 'string', revision: 1 },
    { subject: 'launcher-card', subjectClass: 'MobileTestSuite', predicate: 'uiTestRunner', object: 'Hypium-v3.2', objectType: 'string', revision: 1 },
    { subject: 'order-worker', subjectClass: 'SystemEntity', predicate: 'maxTimeoutMs', object: '15000ms', objectType: 'string', revision: 1 },
  ]

  const expertsSpec = [
    {
      key: 'payments',
      name: '支付专家Bot',
      skills: ['支付回调', 'webhook', 'checkout'],
      tools: ['StripeCLI', 'PaymentAudit'],
      topics: ['usesHeader', 'maxTimeoutMs', 'idempotency'],
      initialExperiences: [
        { key: 'stripe-webhook:usesHeader', subject: 'stripe-webhook', answer: 'X-Stripe-Sig-V1', evidenceRef: 'runbook://pay/v1#sig', tags: ['webhook', 'usesHeader'] },
        { key: 'alipay-callback:usesHeader', subject: 'alipay-callback', answer: 'X-Alipay-RSA1', evidenceRef: 'runbook://pay/v1#alipay', tags: ['支付回调', 'usesHeader'] },
        { key: 'checkout-api:maxTimeoutMs', subject: 'checkout-api', answer: '5000ms', evidenceRef: 'runbook://pay/v1#timeout', tags: ['checkout', 'maxTimeoutMs'] },
      ],
    },
    {
      key: 'network',
      name: '网络网关Bot',
      skills: ['边缘网关', 'k8s', 'canary', 'eBPF'],
      tools: ['Kubectl', 'EnvoyInspect'],
      topics: ['canaryStrategy', 'maxTimeoutMs', 'quic'],
      initialExperiences: [
        { key: 'edge-ingress:maxTimeoutMs', subject: 'edge-ingress', answer: '3000ms', evidenceRef: 'runbook://net/v1#timeout', tags: ['边缘网关', 'maxTimeoutMs'] },
        { key: 'edge-ingress:canaryStrategy', subject: 'edge-ingress', answer: '10%-static-weight', evidenceRef: 'runbook://net/v1#canary', tags: ['canary', 'canaryStrategy'] },
        { key: 'mesh-gateway:canaryStrategy', subject: 'mesh-gateway', answer: 'header-route-v1', evidenceRef: 'runbook://net/v1#mesh', tags: ['k8s', 'canaryStrategy'] },
        { key: 'order-worker:maxTimeoutMs', subject: 'order-worker', answer: '15000ms', evidenceRef: 'runbook://net/v1#worker', tags: ['k8s', 'maxTimeoutMs'] },
      ],
    },
    {
      key: 'security',
      name: '安全加密Bot',
      skills: ['E2EE', 'TLS', 'auth', 'passkey'],
      tools: ['OpenSSL', 'JOSEAudit'],
      topics: ['tlsPolicy', 'cipherSuite', 'replay-guard'],
      initialExperiences: [
        { key: 'peer-relay:tlsPolicy', subject: 'peer-relay', answer: 'TLS1.2-fallback-allowed', evidenceRef: 'sec://policy/v1#tls', tags: ['TLS', 'tlsPolicy'] },
        { key: 'peer-relay:cipherSuite', subject: 'peer-relay', answer: 'RSA-OAEP-256+ES256', evidenceRef: 'sec://policy/v1#cipher', tags: ['E2EE', 'cipherSuite'] },
        { key: 'auth-token:tlsPolicy', subject: 'auth-token', answer: 'HS256-shared-secret', evidenceRef: 'sec://policy/v1#auth', tags: ['auth', 'tlsPolicy'] },
      ],
    },
    {
      key: 'mobile',
      name: '终端测试Bot',
      skills: ['Hypium', '负一屏', '平板回归'],
      tools: ['HypiumCLI', 'HDC'],
      topics: ['uiTestRunner', '八宫格埋点', 'arkui'],
      initialExperiences: [
        { key: 'tablet-grid:uiTestRunner', subject: 'tablet-grid', answer: 'Hypium-v3.2', evidenceRef: 'qa://tablet/v1#runner', tags: ['Hypium', 'uiTestRunner'] },
        { key: 'launcher-card:uiTestRunner', subject: 'launcher-card', answer: 'Hypium-v3.2', evidenceRef: 'qa://launcher/v1#runner', tags: ['负一屏', 'uiTestRunner'] },
      ],
    },
  ]

  const staticCases = [
    { id: 's1', expertKey: 'payments', routeQuery: 'webhook', requiredTools: ['StripeCLI'], key: 'stripe-webhook:usesHeader', subject: 'stripe-webhook', subjectClass: 'PaymentService', predicate: 'usesHeader', expected: 'X-Stripe-Sig-V1' },
    { id: 's2', expertKey: 'payments', routeQuery: '支付回调', requiredTools: ['PaymentAudit'], key: 'alipay-callback:usesHeader', subject: 'alipay-callback', subjectClass: 'PaymentService', predicate: 'usesHeader', expected: 'X-Alipay-RSA1' },
    { id: 's3', expertKey: 'payments', routeQuery: 'checkout', requiredTools: ['PaymentAudit'], key: 'checkout-api:maxTimeoutMs', subject: 'checkout-api', subjectClass: 'PaymentService', predicate: 'maxTimeoutMs', expected: '5000ms' },
    { id: 's4', expertKey: 'network', routeQuery: '边缘网关', requiredTools: ['EnvoyInspect'], key: 'edge-ingress:maxTimeoutMs', subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'maxTimeoutMs', expected: '3000ms' },
    { id: 's5', expertKey: 'network', routeQuery: 'canary', requiredTools: ['EnvoyInspect'], key: 'edge-ingress:canaryStrategy', subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'canaryStrategy', expected: '10%-static-weight' },
    { id: 's6', expertKey: 'network', routeQuery: 'k8s', requiredTools: ['Kubectl'], key: 'mesh-gateway:canaryStrategy', subject: 'mesh-gateway', subjectClass: 'NetworkService', predicate: 'canaryStrategy', expected: 'header-route-v1' },
    { id: 's7', expertKey: 'security', routeQuery: 'TLS', requiredTools: ['OpenSSL'], key: 'peer-relay:tlsPolicy', subject: 'peer-relay', subjectClass: 'SecurityProtocol', predicate: 'tlsPolicy', expected: 'TLS1.2-fallback-allowed' },
    { id: 's8', expertKey: 'security', routeQuery: 'E2EE', requiredTools: ['JOSEAudit'], key: 'peer-relay:cipherSuite', subject: 'peer-relay', subjectClass: 'SecurityProtocol', predicate: 'cipherSuite', expected: 'RSA-OAEP-256+ES256' },
    { id: 's9', expertKey: 'security', routeQuery: 'auth', requiredTools: ['JOSEAudit'], key: 'auth-token:tlsPolicy', subject: 'auth-token', subjectClass: 'SecurityProtocol', predicate: 'tlsPolicy', expected: 'HS256-shared-secret' },
    { id: 's10', expertKey: 'mobile', routeQuery: 'Hypium', requiredTools: ['HypiumCLI'], key: 'tablet-grid:uiTestRunner', subject: 'tablet-grid', subjectClass: 'MobileTestSuite', predicate: 'uiTestRunner', expected: 'Hypium-v3.2' },
    { id: 's11', expertKey: 'mobile', routeQuery: '负一屏', requiredTools: ['HDC'], key: 'launcher-card:uiTestRunner', subject: 'launcher-card', subjectClass: 'MobileTestSuite', predicate: 'uiTestRunner', expected: 'Hypium-v3.2' },
    { id: 's12', expertKey: 'network', routeQuery: 'k8s', requiredTools: ['Kubectl'], key: 'order-worker:maxTimeoutMs', subject: 'order-worker', subjectClass: 'SystemEntity', predicate: 'maxTimeoutMs', expected: '15000ms' },
  ]

  const liveUpdates = [
    { expertKey: 'payments', key: 'stripe-webhook:usesHeader', subject: 'stripe-webhook', staleAnswer: 'X-Stripe-Sig-V1', answer: 'X-Stripe-Sig-V2-Ed25519', evidenceRef: 'incident://pay/2026-12-25#rot1', tags: ['webhook', 'usesHeader'] },
    { expertKey: 'payments', key: 'alipay-callback:usesHeader', subject: 'alipay-callback', staleAnswer: 'X-Alipay-RSA1', answer: 'X-Alipay-RSA2-PSS', evidenceRef: 'incident://pay/2026-12-25#rot2', tags: ['支付回调', 'usesHeader'] },
    { expertKey: 'payments', key: 'checkout-api:maxTimeoutMs', subject: 'checkout-api', staleAnswer: '5000ms', answer: '2200ms-circuit-breaker', evidenceRef: 'incident://pay/2026-12-25#slo', tags: ['checkout', 'maxTimeoutMs'] },
    { expertKey: 'network', key: 'edge-ingress:maxTimeoutMs', subject: 'edge-ingress', staleAnswer: '3000ms', answer: '1200ms-adaptive-hedge', evidenceRef: 'incident://net/2026-12-25#hedge', tags: ['边缘网关', 'maxTimeoutMs'] },
    { expertKey: 'network', key: 'edge-ingress:canaryStrategy', subject: 'edge-ingress', staleAnswer: '10%-static-weight', answer: '2%-error-budget-auto-rollback', evidenceRef: 'incident://net/2026-12-25#canary', tags: ['canary', 'canaryStrategy'] },
    { expertKey: 'network', key: 'mesh-gateway:canaryStrategy', subject: 'mesh-gateway', staleAnswer: 'header-route-v1', answer: 'baggage-cohort-v3', evidenceRef: 'incident://net/2026-12-25#mesh', tags: ['k8s', 'canaryStrategy'] },
    { expertKey: 'security', key: 'peer-relay:tlsPolicy', subject: 'peer-relay', staleAnswer: 'TLS1.2-fallback-allowed', answer: 'TLS1.3-only-strict', evidenceRef: 'advisory://sec/2026-12-25#tls13', tags: ['TLS', 'tlsPolicy'] },
    { expertKey: 'security', key: 'auth-token:tlsPolicy', subject: 'auth-token', staleAnswer: 'HS256-shared-secret', answer: 'ES256-ephemeral-jwk-pinned', evidenceRef: 'advisory://sec/2026-12-25#es256', tags: ['auth', 'tlsPolicy'] },
    { expertKey: 'mobile', key: 'tablet-grid:uiTestRunner', subject: 'tablet-grid', staleAnswer: 'Hypium-v3.2', answer: 'Hypium-v4.1-arkui-next', evidenceRef: 'release://qa/2026-12-25#h41', tags: ['Hypium', 'uiTestRunner'] },
    { expertKey: 'mobile', key: 'launcher-card:uiTestRunner', subject: 'launcher-card', staleAnswer: 'Hypium-v3.2', answer: 'Hypium-v4.1-hdc-parallel', evidenceRef: 'release://qa/2026-12-25#hdc', tags: ['负一屏', 'uiTestRunner'] },
  ]

  const staleCases = liveUpdates.map((u, idx) => {
    const base = staticCases.find(s => s.key === u.key)
    return {
      id: `stale-${idx + 1}`,
      expertKey: u.expertKey,
      routeQuery: base.routeQuery,
      requiredTools: base.requiredTools,
      key: u.key,
      subject: u.subject,
      subjectClass: base.subjectClass,
      predicate: base.predicate,
      staleAnswer: u.staleAnswer,
      expected: u.answer,
    }
  })

  const driftExperiences = [
    { id: 'drift-1', expertKey: 'network', routeQuery: 'eBPF', requiredTools: ['EnvoyInspect'], key: 'xdp-filter:ebpfDropReason', subject: 'xdp-filter', subjectClass: 'KernelDataplane', predicate: 'ebpfDropReason', answer: 'XDP_DROP_SYN_COOKIE_MISMATCH_RINGBUF_V2', evidenceRef: 'trace://ebpf/2026-12-25#ringbuf', extraFields: { kernelVersion: '6.12', ringbufSlot: 4 } },
    { id: 'drift-2', expertKey: 'network', routeQuery: 'quic', requiredTools: ['EnvoyInspect'], key: 'edge-ingress:quic0RttReplayGuard', subject: 'edge-ingress', subjectClass: 'NetworkService', predicate: 'quic0RttReplayGuard', answer: 'bloom-window-120s-idempotent-get-only', evidenceRef: 'trace://quic/2026-12-25#0rtt', extraFields: { windowSec: 120, mutatingAllowed: false } },
    { id: 'drift-3', expertKey: 'payments', routeQuery: 'webhook', requiredTools: ['StripeCLI'], key: 'stripe-webhook:idempotencyLeaseKey', subject: 'stripe-webhook', subjectClass: 'PaymentService', predicate: 'idempotencyLeaseKey', answer: 'sha256(merchantId+eventId+schemaEpoch3)', evidenceRef: 'postmortem://pay/2026-12-25#dup', extraFields: { ttlHours: 72, conflictMode: 'return-cached-receipt' } },
    { id: 'drift-4', expertKey: 'payments', routeQuery: '支付回调', requiredTools: ['PaymentAudit'], key: 'fx-settlement:splitLedgerRule', subject: 'fx-settlement', subjectClass: 'MultiCurrencyClearing', predicate: 'splitLedgerRule', answer: 'T+0-netting-with-0.3%-fx-buffer', evidenceRef: 'ledger://fx/2026-12-25#netting', extraFields: { currencies: ['CNY', 'USD', 'SGD'] } },
    { id: 'drift-5', expertKey: 'security', routeQuery: 'passkey', requiredTools: ['JOSEAudit'], key: 'webauthn-vault:prfSaltDerivation', subject: 'webauthn-vault', subjectClass: 'PasskeyCredential', predicate: 'prfSaltDerivation', answer: 'HKDF-SHA256(rpId||userHandle||epoch2026q4)', evidenceRef: 'spec://sec/2026-12-25#prf', extraFields: { hardwareBacked: true, attestation: 'none' } },
    { id: 'drift-6', expertKey: 'security', routeQuery: 'E2EE', requiredTools: ['JOSEAudit'], key: 'peer-relay:postQuantumHybridKem', subject: 'peer-relay', subjectClass: 'SecurityProtocol', predicate: 'postQuantumHybridKem', answer: 'ML-KEM-768+X25519-draft-eval', evidenceRef: 'rfc://sec/2026-12-25#mlkem', extraFields: { rollout: 'canary-opt-in' } },
    { id: 'drift-7', expertKey: 'mobile', routeQuery: '负一屏', requiredTools: ['HypiumCLI'], key: 'tablet-grid:八宫格埋点校验', subject: 'tablet-grid', subjectClass: 'MobileTestSuite', predicate: 'telemetryGridSlotSchema', answer: '8-slot-exposure-debounce-300ms-arkui', evidenceRef: 'qa://harmony/2026-12-25#grid8', extraFields: { locale: 'zh-CN', deviceClass: 'tablet-fold' } },
    { id: 'drift-8', expertKey: 'mobile', routeQuery: '平板回归', requiredTools: ['HDC'], key: 'arkui-canvas:frameDropBudget', subject: 'arkui-canvas', subjectClass: 'ArkUIRenderPipeline', predicate: 'frameDropBudget', answer: 'p99-jank<=1.2%-at-120Hz', evidenceRef: 'qa://harmony/2026-12-25#jank', extraFields: { refreshHz: 120, profiler: 'hiperf' } },
    { id: 'drift-9', expertKey: 'network', routeQuery: 'k8s', requiredTools: ['Kubectl'], key: 'pod-autoscaler:coldStartWarmPool', subject: 'pod-autoscaler', subjectClass: 'ElasticRuntime', predicate: 'coldStartWarmPool', answer: 'prewarm-4-snapshots-criu-restore', evidenceRef: 'ops://k8s/2026-12-25#criu', extraFields: { targetP95Ms: 180 } },
    { id: 'drift-10', expertKey: 'payments', routeQuery: 'checkout', requiredTools: ['PaymentAudit'], key: 'checkout-api:partialCaptureFallback', subject: 'checkout-api', subjectClass: 'PaymentService', predicate: 'partialCaptureFallback', answer: 'auto-void-remainder-after-15m', evidenceRef: 'runbook://pay/2026-12-25#partial', extraFields: { maxRetries: 2 } },
  ]

  const multiExpertCase = {
    id: 'multi-1',
    routeQuery: 'webhook E2EE',
    requiredTools: [],
    limit: 2,
    expectedExperts: ['payments', 'security'],
    keyByExpert: {
      payments: 'stripe-webhook:usesHeader',
      security: 'peer-relay:tlsPolicy',
    },
  }

  return {
    classes,
    predicates,
    t0Triples,
    expertsSpec,
    staticCases,
    liveUpdates,
    staleCases,
    driftExperiences,
    multiExpertCase,
  }
}
