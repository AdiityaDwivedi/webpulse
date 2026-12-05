import { pathToFileURL } from 'node:url';
import type {
  ModuleDifficulty,
  ModuleFull,
  ModuleMediaAssets,
  ModuleVerboseMetadata,
} from '@webpulse/shared';
import { getDb, modules, notes, type NewModuleRow, type NewNoteRow } from './index';

export type SeedModuleRow = Omit<NewModuleRow, 'id' | 'updatedAt'> & {
  id: string;
  updatedAt: Date;
};

interface DomainTrack {
  category: string;
  codePrefix: string;
  topics: readonly string[];
  tags: readonly string[];
  equipmentPool: readonly { code: string; label: string; nominal: string; tolerance: string }[];
  instructor: {
    name: string;
    role: string;
    department: string;
    bio: string;
  };
}

const DOMAIN_TRACKS: readonly DomainTrack[] = [
  {
    category: 'Rail & Transit Signaling',
    codePrefix: 'SIG',
    topics: [
      'CBTC Moving-Block Headway Optimization',
      'Axle Counter Failover & Track Circuit Diagnostics',
      'Balise Telegram Framing & Odometry Calibration',
      'Interlocking Route Locking Under Degraded Comms',
      'Wayside Zone Controller Handover Timing',
      'Platform Screen Door Interlock Synchronization',
    ],
    tags: ['cbtc', 'signaling', 'headway', 'balise', 'interlocking'],
    equipmentPool: [
      { code: 'SIG-BAL-01', label: 'Eurobalise Uplink Carrier', nominal: '4.234 MHz', tolerance: '+/- 200 Hz' },
      { code: 'SIG-AXL-09', label: 'Axle Wheel Pulse Threshold', nominal: '18.5 mV', tolerance: '+/- 1.2 mV' },
      { code: 'SIG-ZC-04', label: 'Zone Handover Window', nominal: '120 ms', tolerance: '<= 180 ms' },
      { code: 'SIG-TC-12', label: 'Audio Track Shunt Impedance', nominal: '0.06 Ohm', tolerance: '<= 0.10 Ohm' },
    ],
    instructor: {
      name: 'Dr. Elena Rostova',
      role: 'Principal Signaling Architect',
      department: 'Automated Train Control',
      bio: 'Leads CBTC migration and zero-downtime wayside interlocking across high-density metro corridors.',
    },
  },
  {
    category: 'Subterranean RF Networks',
    codePrefix: 'SRF',
    topics: [
      'Leaky-Feeder Coaxial Attenuation in Concrete Bores',
      '700MHz vs 3.5GHz Tunnel Waveguide Propagation',
      'Portal Doppler Shift & Base-Station Re-Selection',
      'Bi-Directional Amplifier Gain Equalization',
      'Multi-Cell Handover Hysteresis Tuning',
      'Cross-Passage Antenna Polarization Isolation',
    ],
    tags: ['rf', 'tunnel', 'leaky-feeder', 'handover', 'propagation'],
    equipmentPool: [
      { code: 'SRF-LF-700', label: 'Coaxial Longitudinal Loss', nominal: '3.4 dB/100m', tolerance: '+/- 0.3 dB' },
      { code: 'SRF-BDA-02', label: 'Repeater Noise Figure', nominal: '4.8 dB', tolerance: '<= 5.5 dB' },
      { code: 'SRF-HO-15', label: 'RSRP Handover Hysteresis', nominal: '3.0 dB', tolerance: '+/- 0.5 dB' },
      { code: 'SRF-VSWR-8', label: 'Tunnel Feedline VSWR', nominal: '1.22:1', tolerance: '<= 1.40:1' },
    ],
    instructor: {
      name: 'Marcus Vance',
      role: 'Lead RF Propagation Engineer',
      department: 'Subterranean Wireless',
      bio: 'Designed multi-band tunnel DAS and high-speed rail cellular continuity corridors across 14 metro lines.',
    },
  },
  {
    category: 'Offline-First Systems',
    codePrefix: 'OFL',
    topics: [
      'Linear RTT Regression & Predictive Degradation',
      'IndexedDB Transactional Outbox & Idempotency Keys',
      'CRDT Delta Merging for Concurrent Field Notes',
      'Workbox Runtime Cache Switching Under Loss',
      'Native CompressionStream Payload Reduction',
      'Jitter-Aware Exponential Backoff Recovery',
    ],
    tags: ['offline-first', 'indexeddb', 'workbox', 'idempotency', 'crdt'],
    equipmentPool: [
      { code: 'OFL-RTT-15', label: 'Degradation Forecast Horizon', nominal: '15.0 s', tolerance: '+/- 1.5 s' },
      { code: 'OFL-GZ-01', label: 'Gzip Payload Ratio', nominal: '0.24', tolerance: '<= 0.35' },
      { code: 'OFL-IDB-04', label: 'Outbox Commit Latency', nominal: '4.2 ms', tolerance: '<= 12.0 ms' },
      { code: 'OFL-BCK-08', label: 'Recovery Jitter Spread', nominal: '25%', tolerance: '15% - 35%' },
    ],
    instructor: {
      name: 'Priya Nair',
      role: 'Staff Distributed Client Engineer',
      department: 'Resilient Web Platform',
      bio: 'Focuses on deterministic local-first architectures, Web Workers, and zero-loss mobile synchronization.',
    },
  },
  {
    category: 'Embedded Telemetry',
    codePrefix: 'EMB',
    topics: [
      'Bogie Accelerometer Ring-Buffer Compression',
      'CAN-FD Bus Arbitration Under Burst Faults',
      'Edge Anomaly Detection with Quantized Filters',
      'Time-Synchronized PTP Telemetry Framing',
      'Low-Power Sleep Scheduling for Wayside Nodes',
      'CRC32 Frame Verification Over Serial Links',
    ],
    tags: ['telemetry', 'can-fd', 'embedded', 'ptp', 'edge'],
    equipmentPool: [
      { code: 'EMB-ACC-03', label: 'Bogie Sampling Rate', nominal: '2.5 kHz', tolerance: '+/- 10 Hz' },
      { code: 'EMB-PTP-07', label: 'Clock Sync Skew', nominal: '420 ns', tolerance: '<= 1000 ns' },
      { code: 'EMB-CAN-11', label: 'Bus Utilization Ceiling', nominal: '62%', tolerance: '<= 75%' },
      { code: 'EMB-BAT-05', label: 'Wayside Node Quiescent Draw', nominal: '1.8 mA', tolerance: '<= 2.5 mA' },
    ],
    instructor: {
      name: 'Kenji Takahashi',
      role: 'Embedded Systems Director',
      department: 'Onboard Diagnostics',
      bio: 'Builds deterministic sensor acquisition pipelines and fault-tolerant railcar telemetry gateways.',
    },
  },
  {
    category: 'Traction Power & Braking',
    codePrefix: 'TPB',
    topics: [
      'Regenerative Braking Line-Voltage Stabilization',
      'Third-Rail DC Substation Load Balancing',
      'Pantograph Arc Detection & Contact Wear Modeling',
      'SiC Inverter Thermal Derating Profiles',
      'Wayside Energy Storage Supercapacitor Dispatch',
      'Harmonic Filtering in 25kV AC Catenary Feeds',
    ],
    tags: ['traction', 'regen-braking', 'inverter', 'substation', 'catenary'],
    equipmentPool: [
      { code: 'TPB-DC-750', label: 'Third-Rail Nominal Voltage', nominal: '750 V DC', tolerance: '600 - 900 V' },
      { code: 'TPB-SIC-04', label: 'Inverter Junction Temp', nominal: '112 C', tolerance: '<= 145 C' },
      { code: 'TPB-CAP-09', label: 'Supercap Bank ESR', nominal: '1.4 mOhm', tolerance: '<= 2.2 mOhm' },
      { code: 'TPB-THD-02', label: 'Catenary Current THD', nominal: '2.8%', tolerance: '<= 4.5%' },
    ],
    instructor: {
      name: 'Hannah Lindqvist',
      role: 'Chief Traction Power Specialist',
      department: 'Electrification Systems',
      bio: 'Specializes in high-efficiency SiC traction drives and wayside regenerative energy capture.',
    },
  },
  {
    category: 'Tunnel Structural Diagnostics',
    codePrefix: 'TSD',
    topics: [
      'Distributed Fiber-Optic Strain Sensing Along Liners',
      'Groundwater Seepage Piezometer Telemetry',
      'Ventilation Shaft Pressure Transient Modeling',
      'Laser LiDAR Clearance Gauge Drift Checks',
      'Joint Displacement Monitoring in Seismic Zones',
      'Concrete Carbonation & Rebar Corrosion Indexing',
    ],
    tags: ['tunneling', 'fiber-optic', 'lidar', 'structural', 'sensors'],
    equipmentPool: [
      { code: 'TSD-FBG-01', label: 'Bragg Grating Strain Resolution', nominal: '1.2 uStrain', tolerance: '+/- 0.3' },
      { code: 'TSD-LDR-06', label: 'Profile Scan Tolerance', nominal: '2.0 mm', tolerance: '<= 3.5 mm' },
      { code: 'TSD-PIZ-03', label: 'Hydrostatic Pore Pressure', nominal: '145 kPa', tolerance: '<= 210 kPa' },
      { code: 'TSD-AIR-10', label: 'Piston Effect Draft Peak', nominal: '11.4 m/s', tolerance: '<= 15.0 m/s' },
    ],
    instructor: {
      name: 'Carlos Mendez',
      role: 'Geotechnical Instrumentation Lead',
      department: 'Civil Infrastructure Monitoring',
      bio: 'Oversees automated structural health telemetry across 180 km of deep-bore transit tunnels.',
    },
  },
  {
    category: 'Edge Caching & Compression',
    codePrefix: 'ECC',
    topics: [
      'Adaptive DTO Projection Under Bandwidth Collapse',
      'Web Worker Inverted Index Search Acceleration',
      'Streaming Gzip Chunk Framing in Browser APIs',
      'Service Worker Stale-While-Revalidate Policies',
      'Predictive Media Manifest Pre-Warming',
      'Zero-Copy Structured Clone Transfers to Workers',
    ],
    tags: ['compression', 'web-worker', 'caching', 'dto', 'streaming'],
    equipmentPool: [
      { code: 'ECC-WRK-01', label: 'Worker Search P95 Latency', nominal: '6.5 ms', tolerance: '<= 20.0 ms' },
      { code: 'ECC-DTO-04', label: 'Lite DTO Byte Savings', nominal: '88%', tolerance: '>= 75%' },
      { code: 'ECC-PRE-02', label: 'Prefetch Queue Concurrency', nominal: '2', tolerance: '<= 2' },
      { code: 'ECC-ABT-09', label: 'Abort RTT Ceiling', nominal: '950 ms', tolerance: '900 - 1000 ms' },
    ],
    instructor: {
      name: 'Aisha Al-Mansoor',
      role: 'Principal Performance Engineer',
      department: 'Edge Compute & Storage',
      bio: 'Architects low-latency browser compute pipelines and adaptive media delivery under constrained links.',
    },
  },
  {
    category: 'Acoustic Fault Analysis',
    codePrefix: 'AFA',
    topics: [
      'Wheel-Flat Acoustic Signature Classification',
      'Rail Corrugation Spectral Envelope Tracking',
      'Bearing Spall Ultrasound Demodulation',
      'Tunnel Reverberation Impulse Cancellation',
      'Switch Point Machine Motor Current Harmonics',
      'Doppler-Compensated Wayside Microphone Arrays',
    ],
    tags: ['acoustics', 'fft', 'bearings', 'diagnostics', 'spectral'],
    equipmentPool: [
      { code: 'AFA-MIC-08', label: 'Wayside Array Bandwidth', nominal: '40 Hz - 48 kHz', tolerance: '+/- 1.5 dB' },
      { code: 'AFA-FFT-12', label: 'Spectral Window Overlap', nominal: '75%', tolerance: '50% - 85%' },
      { code: 'AFA-SNR-05', label: 'Tunnel Floor SNR', nominal: '19.5 dB', tolerance: '>= 14.0 dB' },
      { code: 'AFA-SWP-03', label: 'Point Throw Duration', nominal: '3.2 s', tolerance: '2.5 - 4.0 s' },
    ],
    instructor: {
      name: 'Dr. Henrik Lindholm',
      role: 'Acoustic Diagnostics Fellow',
      department: 'Predictive Maintenance',
      bio: 'Develops real-time wayside acoustic arrays for early bearing and railhead defect detection.',
    },
  },
];

const DIFFICULTIES: readonly ModuleDifficulty[] = ['Beginner', 'Intermediate', 'Advanced'];

const CORRIDORS: readonly string[] = [
  'Northgate Bore',
  'Harbor Cross-Tube',
  'Midtown Spine',
  'Riverbed Express Tunnel',
  'Eastgate Viaduct',
  'Metro Loop Sector 7',
  'Alpine Approach Portal',
  'Docklands Sub-Surface',
];

function deterministicUuid(index: number): string {
  const hexSuffix = index.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hexSuffix}`;
}

function buildVerboseMetadata(
  index: number,
  track: DomainTrack,
  topic: string,
  corridor: string,
  durationSec: number,
): ModuleVerboseMetadata {
  const chapterSpan = Math.floor(durationSec / 5);
  const chapters = [
    'System Architecture & Baseline Envelope',
    'Degradation Physics & Signal Path Modeling',
    'Field Calibration & Threshold Verification',
    'Failure Mode Isolation & Fallback Protocols',
    'Post-Incident Recovery & Telemetry Audit',
  ].map((chapterTitle, chapterIdx) => ({
    id: `mod-${index}-ch-${chapterIdx + 1}`,
    title: `${chapterIdx + 1}. ${chapterTitle}`,
    startSec: chapterIdx * chapterSpan,
    endSec: chapterIdx === 4 ? durationSec : (chapterIdx + 1) * chapterSpan,
    keyTakeaways: [
      `Validate ${topic} parameters across ${corridor} operational windows before entering blind RF zones.`,
      `Cross-check hardware margins against ${track.equipmentPool[chapterIdx % track.equipmentPool.length]?.code ?? 'SPEC-01'} tolerances under peak commuter load.`,
      `Ensure deterministic local buffering and checksum validation prior to wayside link handover.`,
    ],
    diagramSpec: `svg:${track.codePrefix.toLowerCase()}-flow-m${index}-c${chapterIdx + 1}`,
  }));

  const fieldChecklist = [
    `Confirm calibration baseline for ${corridor} prior to scheduled departure window.`,
    `Verify local IndexedDB snapshot integrity and confirm zero pending unacknowledged alerts.`,
    `Inspect primary sensor/radio termination torque and log baseline attenuation in dB.`,
    `Run 15-second linear ramp check on probe gateway and record dRTT/dt slope threshold.`,
    `Validate fallback media stream transition from HD_1080P through SD_360P to audio-transcript mode.`,
    `Archive signed field inspection transcript with deterministic UUID idempotency token.`,
  ];

  const equipmentSpecs = track.equipmentPool.map((spec, specIdx) => ({
    code: `${spec.code}-${String((index + specIdx) % 97).padStart(2, '0')}`,
    label: spec.label,
    nominalValue: spec.nominal,
    tolerance: spec.tolerance,
    notes: `Calibrated for ${corridor} ambient profile; audited in revision ${2026}.${(index % 4) + 1}.`,
  }));

  const quizQuestions = [
    {
      id: `mod-${index}-q-1`,
      prompt: `During ${topic} inside ${corridor}, what is the primary indicator triggering proactive fallback before full signal loss?`,
      options: [
        'Positive RTT linear regression slope projecting threshold breach within 15 seconds',
        'Waiting for a full 15-second TCP socket timeout after packet drop reaches 100%',
        'Disabling client-side caching until the vehicle exits the tunnel',
        'Polling the server every 100ms with uncompressed full module payloads',
      ],
      correctIndex: 0,
      explanation: `Linear projection over recent probe samples detects rising latency in ${corridor} early enough to prefetch assets and step down bandwidth proactively.`,
    },
    {
      id: `mod-${index}-q-2`,
      prompt: `When switching to lite DTO mode for ${track.category}, which fields are retained for uninterrupted commuter study?`,
      options: [
        'Raw 1080p video segments and full nested quiz/equipment blobs',
        'Core module identifiers, summary, audio stream URL, and compact transcript preview',
        'Only the UUID primary key without title or category facets',
        'Uncompressed telemetry histograms for all 500 modules',
      ],
      correctIndex: 1,
      explanation: 'Lite DTOs preserve essential navigation, search metadata, audio playback, and transcript previews while shedding multi-kilobyte verbose metadata.',
    },
    {
      id: `mod-${index}-q-3`,
      prompt: `How are duplicate field-note mutations prevented when flushing the offline outbox after exiting ${corridor}?`,
      options: [
        'Dropping edits made while offline and prompting the user to retype them',
        'Attaching a stable client-generated UUID Idempotency-Key verified by Postgres',
        'Running mutations sequentially without retry tracking',
        'Overwriting server records blindly without version checks',
      ],
      correctIndex: 1,
      explanation: 'Each queued mutation carries a deterministic Idempotency-Key persisted in idempotency_keys so retries never duplicate writes.',
    },
  ];

  const referenceDocuments = [
    {
      id: `ref-${index}-1`,
      title: `${track.codePrefix} Field Engineering Standard — ${corridor} Edition`,
      url: `https://standards.webpulse.local/docs/${track.codePrefix.toLowerCase()}-${index}`,
      revision: `REV-2026.${(index % 9) + 1}`,
      abstract: `Comprehensive operating envelope, maintenance tolerances, and predictive telemetry bounds for ${topic} deployments across heavy commuter rail.`,
    },
    {
      id: `ref-${index}-2`,
      title: `Resilient Synchronization & Edge Compute Patterns for ${track.category}`,
      url: `https://standards.webpulse.local/papers/edge-${index}`,
      revision: `TR-${100 + (index % 900)}`,
      abstract: `Empirical comparison of proactive 15-second network forecasting versus naive reactive timeouts across subterranean corridors.`,
    },
    {
      id: `ref-${index}-3`,
      title: `Diagnostic Runbook ${track.codePrefix}-${String(index).padStart(3, '0')}`,
      url: `https://standards.webpulse.local/runbooks/${index}`,
      revision: `OPS-${(index % 12) + 1}`,
      abstract: `Step-by-step field verification procedures, safe rollback tolerances, and compressed log archival procedures.`,
    },
  ];

  return {
    instructor: track.instructor,
    chapters,
    fieldChecklist,
    equipmentSpecs,
    quizQuestions,
    referenceDocuments,
    telemetryBenchmarks: {
      baselineRttMs: 42 + (index % 25),
      tunnelPeakRttMs: 920 + (index % 180),
      expectedLiteSavingsPct: 89,
      nominalBitrateKbps: 128 + (index % 4) * 64,
      corridorCode: `${track.codePrefix}-${String(index).padStart(3, '0')}`,
    },
  };
}

function buildTranscript(
  index: number,
  track: DomainTrack,
  topic: string,
  corridor: string,
): string {
  return [
    `[00:00] Welcome to Module ${index}: ${topic} in the ${corridor} operational sector.`,
    `[01:15] Today's field briefing examines how ${track.category} workloads behave when a commuter train transitions from open-air 5G coverage into deep concrete bore attenuation.`,
    `[03:30] Notice the probe telemetry trace: nominal round-trip latency sits near ${42 + (index % 18)} milliseconds in clear surface conditions, but as the consist approaches the portal, modal dispersion and handover contention drive a steady positive RTT slope.`,
    `[06:05] Rather than waiting for a stalled socket or 15-second hard timeout, predictive regression calculates dRTT/dt over the trailing 8 probes and raises an early warning roughly 13 to 15 seconds prior to link collapse.`,
    `[08:40] At that exact inflection point, we pre-warm the upcoming two modules into IndexedDB, shift background telemetry writes into the transactional outbox, step media down from HD 1080p to SD 360p and then audio plus transcript, and engage gzip compression with lite DTO projection.`,
    `[11:20] Meanwhile, full-text search across all 500 field modules transitions seamlessly from the remote Postgres query endpoint to a local client Web Worker operating over the cached catalog—preserving sub-20ms query responsiveness even inside a 100% packet-drop tunnel.`,
    `[14:10] On portal exit, the sync manager flushes queued P0 field notes using exponential backoff with jitter and UUID Idempotency-Key deduplication, guaranteeing zero lost notes and zero duplicate commits.`,
  ].join(' ');
}

/**
 * Generates deterministic realistic commuter/engineering study modules for database seeding and testing.
 */
export function buildSeedModules(count = 500): SeedModuleRow[] {
  const rows: SeedModuleRow[] = [];
  const baseTimestamp = new Date('2026-12-01T08:00:00.000Z').getTime();

  for (let i = 1; i <= count; i++) {
    const track = DOMAIN_TRACKS[(i - 1) % DOMAIN_TRACKS.length]!;
    const topic = track.topics[Math.floor((i - 1) / DOMAIN_TRACKS.length) % track.topics.length]!;
    const corridor = CORRIDORS[(i * 3) % CORRIDORS.length]!;
    const difficulty = DIFFICULTIES[(i - 1) % DIFFICULTIES.length]!;
    const durationSec = 780 + ((i * 47) % 1020);
    const id = deterministicUuid(i);
    const slug = `${track.codePrefix.toLowerCase()}-${String(i).padStart(3, '0')}-${topic
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')}`;
    const title = `[${track.codePrefix}-${String(i).padStart(3, '0')}] ${topic} — ${corridor}`;
    const summary = `Field engineering briefing covering ${topic.toLowerCase()} across ${corridor}, including bandwidth-adaptive diagnostics and offline recovery procedures.`;

    const transcript = buildTranscript(i, track, topic, corridor);
    const mediaAssets: ModuleMediaAssets = {
      hdVideoUrl: `/api/media/${slug}/hd-1080p.mp4`,
      sdVideoUrl: `/api/media/${slug}/sd-360p.mp4`,
      audioUrl: `/api/media/${slug}/audio-64k.m4a`,
      hdSizeBytes: 64_000_000 + (i % 15) * 4_500_000,
      sdSizeBytes: 14_000_000 + (i % 10) * 1_200_000,
      audioSizeBytes: 2_400_000 + (i % 8) * 350_000,
      transcriptSizeBytes: Buffer.byteLength(transcript, 'utf8'),
    };

    const metadata = buildVerboseMetadata(i, track, topic, corridor, durationSec);
    const updatedAt = new Date(baseTimestamp + i * 60_000);

    rows.push({
      id,
      slug,
      sequenceOrder: i,
      title,
      summary,
      category: track.category,
      difficulty,
      durationSec,
      tags: [...track.tags, corridor.toLowerCase().replace(/\s+/g, '-')],
      mediaAssets,
      transcript,
      metadata,
      createdAt: updatedAt,
      updatedAt,
    });
  }

  return rows;
}

/**
 * Helper to materialize `ModuleFull` JSON shape from a seed row for schema/size assertions.
 */
export function seedRowToModuleFull(row: SeedModuleRow): ModuleFull {
  return {
    id: row.id,
    slug: row.slug,
    sequenceOrder: row.sequenceOrder,
    title: row.title,
    summary: row.summary,
    category: row.category,
    difficulty: row.difficulty,
    durationSec: row.durationSec,
    tags: row.tags,
    mediaAssets: row.mediaAssets,
    transcript: row.transcript,
    metadata: row.metadata,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type SeedNoteRow = Omit<NewNoteRow, 'updatedAt' | 'createdAt'> & {
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Generates 3 realistic starter field notes linked to early seeded modules
 * so the Notes workspace opens populated cleanly from Neon Postgres.
 */
export function buildSeedNotes(): SeedNoteRow[] {
  const baseMs = new Date('2026-12-03T07:45:00.000Z').getTime();
  return [
    {
      id: '00000000-0000-4000-8001-000000000001',
      moduleId: deterministicUuid(1),
      title: 'Northgate Portal — Pre-Entry RSSI & RTT Slope Log',
      body: 'Signal attenuation began 400m ahead of Northgate Bore; predictive ramp alert fired 14s prior to handover blackout and buffered next modules cleanly.',
      tags: ['northgate', 'cbtc', 'pre-tunnel'],
      version: 1,
      clientUpdatedAt: new Date(baseMs),
      createdAt: new Date(baseMs),
      updatedAt: new Date(baseMs),
    },
    {
      id: '00000000-0000-4000-8001-000000000002',
      moduleId: deterministicUuid(2),
      title: 'Harbor Cross-Tube — Adaptive Media Step-Down Audit',
      body: 'Observed 85% reduction in media chunk size after automatic HD 1080p to SD 360p switch; zero playback stalls while traversing submarine bore.',
      tags: ['harbor-tube', 'adaptive-media', 'rf'],
      version: 1,
      clientUpdatedAt: new Date(baseMs + 900_000),
      createdAt: new Date(baseMs + 900_000),
      updatedAt: new Date(baseMs + 900_000),
    },
    {
      id: '00000000-0000-4000-8001-000000000003',
      moduleId: deterministicUuid(3),
      title: 'Midtown Spine — Offline Outbox Batch Reconciliation',
      body: 'Three queued inspection notes committed in a single gzip-compressed recovery batch upon emerging into surface 5G coverage with zero duplicate rows.',
      tags: ['midtown', 'idempotency', 'sync'],
      version: 1,
      clientUpdatedAt: new Date(baseMs + 1_800_000),
      createdAt: new Date(baseMs + 1_800_000),
      updatedAt: new Date(baseMs + 1_800_000),
    },
  ];
}

export async function seedDatabase(count = 500): Promise<number> {
  const db = getDb();
  const rows = buildSeedModules(count);
  const chunkSize = 50;

  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const batch = rows.slice(offset, offset + chunkSize);
    await db
      .insert(modules)
      .values(batch)
      .onConflictDoNothing({ target: modules.id });
  }

  const starterNotes = buildSeedNotes();
  await db
    .insert(notes)
    .values(starterNotes)
    .onConflictDoNothing({ target: notes.id });

  return rows.length;
}

const isMainEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainEntry) {
  seedDatabase(500)
    .then((inserted) => {
      console.log(`Seeded ${inserted} modules into Postgres.`);
      process.exit(0);
    })
    .catch((err: unknown) => {
      console.error('Failed to seed WebPulse modules:', err);
      process.exit(1);
    });
}
