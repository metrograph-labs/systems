// @mark1russell7/harness: a fault-injection harness for connection timers. A cell is a topology,
// its settings, a workload, a fault and a prediction. The harness runs it in new Docker
// environments that code builds (Testcontainers), measures on the one monotonic clock of the VM,
// and gives each cell a verdict. A topology is a chain of hops, a replicated group under its
// Sentinels, a replica set whose members elect their own primary, or a cluster of RabbitMQ whose
// quorum queue elects its leader, or a cluster of etcd whose history a checker of linearizability
// judges. A program with its own
// detector, a WebSocket heartbeat, writes lines that the kernel stamps. The subject of a cell is
// data: an image pinned by digest, a build context, or an image that the harness ships. The disk
// tier applies a disk plan to the files of a program on LazyFS: a power cut loses each write after
// the last fsync, or a part of one write. A fault layer above LazyFS fails an fsync, fills the disk or
// slows each write and fsync (`openDiskLab`, `runDiskFault`). The fabric tier silences a spine of a BGP
// fabric under containerlab, and records the moves of the routes and a stream of datagrams (`openFabricLab`, `runFabricFault`).
// A network is a topology as a graph, with a law for its reach. A lab opens it, applies one fault to one end of a link, and
// starts a command that finds the cause (`networkOfTopology`, `networkReach`, `openNetworkLab`, `runNetworkCase`).
// Three sites on routed links with a real delay: the time of a write of four stores when a route fails or moves
// (`openSitesLab`, `ackTrip`, `needsB`, `sitesRecordProblems`).
export type { AckSet, ReplicaSite, Site, SiteWrite, SitesFault, SitesRecord, StoreStream, StreamReading, StreamTimes } from "./sites.ts";
export {
  SITES,
  SITES_FABRIC,
  SITES_RECORD_FORMAT,
  SITE_LINKS,
  STORE_ACKS,
  STORE_STREAMS,
  ackTrip,
  needsB,
  settledAt,
  siteTrips,
  sitesRecordProblems,
  streamTimes,
} from "./sites.ts";
export type { SitesLab } from "./sites-lab.ts";
export { SITES_IMAGES, openSitesLab } from "./sites-lab.ts";
// The merge of two branches of a document after a partition: a transport with the document as a parameter, its law and a control
// (`openMergePeer`, `mergeLaw`, `logDocument`). A run has two programs and a partition (`openMergePair`), and a lab puts them into two
// of the three sites (`openMergeLab`, `mergeRecordProblems`).
export type { BranchDocument, Frame, FrameKind, LogDocument, MergeLaw, MergePlan } from "./merge.ts";
export { FIRST_FLIGHT, FRAME_KINDS, FRAME_LIMIT, encodeFrame, exchangeLaw, flightTrips, frameReader, logDocument, mergeLaw } from "./merge.ts";
export type { MergeEvent, MergePeer, MergePeerOptions, MergeTimers } from "./merge-peer.ts";
export { openMergePeer } from "./merge-peer.ts";
export type { DocumentModule, MergeExpectation, MergeLine, MergePair, MergePairOptions, MergePeerReading, MergeProgramConfig, MergeReading, MergeRun, MergeSite } from "./merge-run.ts";
export { CONTROL_DOCUMENT, MERGE_SLACK_MS, editLine, mergeProgram, mergeReadingProblems, openMergePair } from "./merge-run.ts";
export type { MergeLab, MergeRecord } from "./merge-lab.ts";
export { MERGE_RECORD_FORMAT, MERGE_TIMERS, mergeRecordProblems, openMergeLab } from "./merge-lab.ts";
// The path tier fails one path of an equal-cost set, and compares each flow with the path that the hash of the kernel picks
// for it (`openPathLab`, `runPathFault`, `hitShare`).
// A LAN lab opens a switched site from data: hosts, guests, VLANs and the rules of a router. It loses a host or a cable, and
// it compares the reach of the guests with the law of the site (`openLanLab`, `runLanFault`, `lanReach`).
// The gate of the VM tier compares the records of one arm in a guest of QEMU with the cases of its self-test (`vmArmProblems`).
// The gate of the k3s rung compares the record of two guests, a k3s server and an agent that loses its power, with its cases (`k3sArmProblems`).

export type {
  BuildImage,
  BuildPackages,
  Cell,
  Client,
  ClientCapability,
  ClientImage,
  Cluster,
  Kafka,
  KafkaPause,
  PauseBand,
  PausePrediction,
  RunPause,
  ClusterClientAt,
  ClusterStage,
  DriverBand,
  DriverStep,
  EtcdCluster,
  FaultPlace,
  Group,
  GroupPlace,
  GroupPrediction,
  GroupRole,
  Fabric,
  FabricManifest,
  Hop,
  HopEvent,
  HopPlace,
  HopSignal,
  HistoryVerdict,
  HopWrite,
  HttpProbe,
  Jitter,
  ImageSource,
  KvProbe,
  LineCount,
  LineMatch,
  MiddleboxEvent,
  MiddleboxExpectation,
  MiddleboxForm,
  Observer,
  Outcomes,
  Pair,
  CountBand,
  DeliveryPrediction,
  Fault,
  PinnedImage,
  KernelRecord,
  Prediction,
  ConntrackPrediction,
  ContainerLimits,
  CpuShares,
  HostSysctl,
  LoadBand,
  LoadConnections,
  LoadPlan,
  LoadStream,
  LoadPrediction,
  LoadWindow,
  MemoryLimits,
  MemoryOomPrediction,
  MemoryOomTask,
  MemoryPrediction,
  MemoryStep,
  MemoryThrottlePrediction,
  EgressBurst,
  EgressPacketLaw,
  EgressPrediction,
  PortsPrediction,
  ProbeEvent,
  ProxyHop,
  ProxyTime,
  QueueBand,
  QueueConnection,
  QueueEnd,
  QueuePrediction,
  Reconnects,
  Recovers,
  Reference,
  Replies,
  Drill,
  ReplicaSet,
  ReplicaSetStage,
  RouterHop,
  RequestPrediction,
  RttRange,
  Run,
  RunBackup,
  RunDrill,
  DrillRoom,
  RunCpus,
  RunGroup,
  RunPart,
  RunFabric,
  RunResources,
  RunRoute,
  RunStream,
  RunTopology,
  SentinelEvent,
  SentinelStage,
  Shipped,
  ShippedImage,
  Stage,
  StageBand,
  Subject,
  Target,
  Topology,
  Toxic,
  SiblingPlace,
  WsProbe,
} from "./cell.ts";
export { CLIENT_CAPABILITIES, environmentProblems, isHopPlace, isSiblingPlace, latestEndOf } from "./cell.ts";
export type { CallReading, ProgramEvent, ReconnectReading } from "./application.ts";
export {
  DROP_HANDLING,
  callOf,
  closeOrExit,
  dropFinding,
  dropOf,
  exitOf,
  firstUnanswered,
  jitterOfLines,
  leftAfter,
  pingsOf,
  pongsOf,
  programLines,
  reconnectFinding,
  reconnectOf,
} from "./application.ts";
export type { DeliveryReading, DeliveryStream } from "./delivery.ts";
export { deliveryFinding, deliveryOf, streamEnded, streamOf } from "./delivery.ts";
export type { FaultPulse, PulseStamp } from "./pulses.ts";
export { FIRST_PULSE, PULSE_LATE, pulsesProblems, pulsesVoid } from "./pulses.ts";
export type { EstimateVerdict, LoadJudgement, LoadSpread, LoadVerdict, RunEstimate, RunLoad, WindowCount } from "./load.ts";
export { CLOSED_TOLERANCE, LOAD_FORMAT, LOAD_PATH, LOAD_POOL_LIMIT, SCHEDULE_PATH, connectionsProblems, estimateOf, estimateVerdict, loadOf, loadPlanOf, loadVerdict, poolOf, streamsLoadOf } from "./load.ts";
export type { Crossings, Measured, Outcome, Reordering, RequestReading, SocketPlace } from "./observe.ts";
export { crossingsOf, jitterOf, measure, reorderingOf, requestOf, socketOf } from "./observe.ts";
export type { ConntrackReading, StallReading } from "./conntrack.ts";
export { measureConntrack } from "./conntrack.ts";
export type { MemoryReading, MemoryStepLaw, MemoryStepReading, MemoryTaskReading } from "./memory.ts";
export { chargesOf, measureMemory, stepBand } from "./memory.ts";
export type { EgressPacketReading, EgressReading } from "./egress.ts";
export { measureEgress } from "./egress.ts";
export type { PortsReading, StackChange } from "./ports.ts";
export { measurePorts } from "./ports.ts";
export type {
  HostLimits,
  ResourceChange,
  ResourceCpu,
  ResourceDevice,
  ResourceLimits,
  ResourceMemory,
  ResourceNetwork,
  ResourceOptions,
  ResourceReader,
  ResourceReading,
  ResourceTraffic,
} from "./resources.ts";
export {
  RESOURCES_EVENT,
  RESOURCES_PROGRAM,
  cgroupKeyed,
  cgroupLimit,
  cgroupNumber,
  cpuMaxOf,
  cpuStatOf,
  cpusOfList,
  hostLimitsOf,
  limitsProblems,
  memoryStatOf,
  networkOf,
  resourceArgs,
  resourceChange,
  resourceReadingIn,
  resourceReadingOf,
} from "./resources.ts";
export type { QueueConnectionReading, QueueReading } from "./queue.ts";
export { measureQueue } from "./queue.ts";
export type { DriverSocket, DriverStepTime } from "./driver.ts";
export { fieldOf, matches, measureDriver, referenceOf, socketAt, socketsOf } from "./driver.ts";
export type { ErrorOnTheWay, GroupMeasured, GroupReading, PairSets, Writes } from "./timeline.ts";
export {
  CLUSTER_STAGES,
  MEMBER_MARKS,
  NODE_MARKS,
  REPLICA_SET_STAGES,
  STAGES,
  errorsOf,
  lagsOf,
  clusterStagesOf,
  measureGroup,
  replicaSetStagesOf,
  stagesOf,
  writesOf,
} from "./timeline.ts";
export type { Decision, GroupVerdict, Interval, Pairing, ReconnectVerdict, Spread, StageVerdict, TimeFromFault, Verdict } from "./verdict.ts";
export {
  INJECT,
  NOISE,
  RELATIVE,
  STEPS,
  commitVoid,
  delayVoids,
  groupVerdictOf,
  medianInterval,
  noiseOf,
  pairingOf,
  pairingsOf,
  quantileOf,
  requestWords,
  spreadOf,
  verdictOf,
} from "./verdict.ts";
export type { Exec, HopParts, KernelFacts, LabActs, LabParts } from "./acts.ts";
export { faultArgs, hzOf, kernelFacts, labActs, lostAtClock, stamped } from "./acts.ts";
export type { Agent, FaultOptions, FaultSide, HostSetting, Lab, LabOptions, Lines, Manifest, ManifestHop, NetworkFault, OpenLab, Probe, ReaderSidecar, Sibling, SiblingOptions } from "./lab.ts";
export { LISTING, NETWORK_FAULTS, PUMP, PUMP_SLACK, buildOf, clientOf, consoleArgs, deviceOf, endpointAfter, execIn, harnessRecord, lines, openLab, readerOver, resourceReader, routesOf, runTopologyOf, shippedClientRecord, templated, toxicArgs, toxicBody, withLimits, withPid } from "./lab.ts";
export { INSERT, RESTART, STANDBY_READY, cancelsOf, numbersOf, openStandby, pairArgs, pairOnce, standbyCommand } from "./standby.ts";
export type { HostActs, HostPlaces, PlayedEdge, SiblingAct } from "./host-acts.ts";
export { hostActs, playFaults } from "./host-acts.ts";
export type { RadioPlace, RadioState } from "./host-radio.ts";
export { RADIO_ADDRESS, RADIO_DEVICE, radioState } from "./host-radio.ts";
export type { Lease, LeaseServer } from "./host-services.ts";
export type { FaultEdge, HostFault, HostFaultKind, HostParts, Ipv6Fault, LeaseFault, RadioFault, RadioPart, SiblingPart, TimedFault } from "./host-faults.ts";
export { IPV6_FAULTS, LEASE_FAULTS, faultEdges, hostFaultProblems, hostProblems } from "./host-faults.ts";
export type { HostTopologyName } from "./host-topologies.ts";
export { HOST_CLIENT, HOST_TOPOLOGIES, HOST_TOPOLOGY_NAMES, RESOLVER_ANSWER, RESOLVER_NAME } from "./host-topologies.ts";
export type { ClockPair, FabricLab, FabricParts, LeafSessions, LeafViews, RouteLine, Router, SilenceDrops, Spine } from "./fabric.ts";
export {
  DAEMONS,
  EQUAL_COST_SYSCTLS,
  FABRIC_CLIENT,
  FABRIC_DEVICE,
  FABRIC_TARGET,
  FRR_IMAGE,
  ROUTERS,
  containerlabVersion,
  forwardDrops,
  frrConf,
  host,
  laterMove,
  leafLacks,
  leafRouteAfter,
  monitorRoutes,
  monotonicAt,
  openFabric,
  routeLine,
  sessionsOf,
  silenceDrops,
  topologyOf,
} from "./fabric.ts";
export type {
  FabricArrival,
  FabricControl,
  FabricFault,
  FabricFaultKind,
  FabricGap,
  FabricImage,
  FabricLabOptions,
  FabricLeafRecord,
  FabricPinnable,
  FabricRecord,
  FabricRouteRecord,
  FabricStamp,
  FabricStreamRecord,
  FabricTcpError,
  FabricTcpRecord,
  FabricTierLab,
} from "./fabric-tier.ts";
export {
  FABRIC_RECORD_FORMAT,
  FABRIC_SINK_SCRIPT,
  FABRIC_STREAM_IMAGE,
  FABRIC_STREAM_INTERVAL_MS,
  FABRIC_STREAM_PORT,
  FABRIC_STREAM_SCRIPT,
  FABRIC_TIER_BFD_TIMERS,
  FABRIC_TIER_FAULTS,
  FABRIC_TIER_TIMERS,
  arrivalOf,
  detectorOrderProblems,
  fabricFaultProblems,
  fabricRecordProblems,
  fabricStreamOf,
  openFabricLab,
  runFabricFault,
  tcpErrorOf,
  tcpRecoveryLimit,
} from "./fabric-tier.ts";
export type { FlowPath, FlowReading, FlowsReading, PathFlow, PathLab, PathOrder, PathRecord, PathRedial, PathSeeds, PathShare, RedialReading } from "./path-tier.ts";
export {
  FLOWS,
  FLOW_INTERVAL_MS,
  HEALTHY_MS,
  PATHS,
  PATH_FLOWS_SCRIPT,
  PATH_RECORD_FORMAT,
  PATH_SEEDS,
  PATH_TIER_FABRIC,
  hitBy,
  hitShare,
  openPathLab,
  orderOf,
  pathFlowsOf,
  pathRecordProblems,
  pathRedialsOf,
  pathShareOf,
  routeQueries,
  runPathFault,
  samePlace,
  spinesOf,
} from "./path-tier.ts";
export type { Lan, LanCommand, LanControl, LanFault, LanFaultKind, LanGuest, LanLab, LanLabOptions, LanNetwork, LanReach, LanRecord, LanRule } from "./lan.ts";
export {
  LAN_FAULTS,
  LAN_RECORD_FORMAT,
  LAN_ROUTER,
  SAMPLE_LAN,
  lanFaultCommands,
  lanFaultProblems,
  lanHosts,
  lanProblems,
  lanReach,
  lanReachProblems,
  lanRecordProblems,
  lanScripts,
  lanTopology,
  openLanLab,
  runLanFault,
} from "./lan.ts";
export type { LinkCounterTexts, LinkCounters, LinkFault, LinkFaultKind, Network, NetworkControl, NetworkEnd, NetworkFiles, NetworkLink, NetworkNode, NetworkNodeKind, NetworkReach, NetworkRoute, NetworkRouting } from "./network.ts";
export {
  DIAGNOSIS_NETWORK,
  LINK_FAULTS,
  NETWORK_DAEMONS,
  NETWORK_FORMAT,
  addressOf,
  endAt,
  hostCommands,
  idleFault,
  linkCounters,
  linkFaultCommands,
  linkFaultNodes,
  linkFaultProblems,
  networkFrrConf,
  networkOfTopology,
  networkPaths,
  networkProblems,
  networkReach,
  networkRoute,
  networkSysctls,
  networkTopology,
  prefixOf,
  routerOf,
  staticRoutes,
  withHost,
} from "./network.ts";
export type { CaseStamps, NetworkAnswer, NetworkCase, NetworkCaseRecord, NetworkLab, NetworkLabOptions, NetworkOutput, NetworkService } from "./network-lab.ts";
export {
  DIAGNOSIS_SERVICES,
  NETWORK_CA,
  NETWORK_CASE_FORMAT,
  NETWORK_DNS_SCRIPT,
  NETWORK_DOMAIN,
  NETWORK_FILES,
  NETWORK_HTTPS_SCRIPT,
  echoCount,
  hostAddresses,
  networkAskArgv,
  networkCaseProblems,
  networkCertificate,
  networkNames,
  openNetworkLab,
  reachOver,
  runNetworkCase,
  serviceCommand,
  serviceProblems,
  wholeNetwork,
  withServices,
} from "./network-lab.ts";
export type { VmArm, VmCase, VmCellRecord, VmControlCase, VmFaultCase, VmFaultKind, VmGuestFaultKind, VmHostCase, VmHostFaultKind, VmLeaseCase, VmLossCase } from "./vm-tier.ts";
export { CELL_RECORD_FORMAT, VM_GUEST_FAULTS, VM_HOST_FAULTS, VM_TIER_FAULTS, vmArmProblems } from "./vm-tier.ts";
export type { VmClockStep, VmFaults, VmFsyncFail, VmLease, VmLeaseSystem, VmLoss, VmPowerOff } from "./vm-faults.ts";
export type { VmHost, VmNicLink, VmNicPhase, VmNicPhaseName, VmNicRun, VmServiceSubject, VmSharedFault, VmTakeover } from "./vm-host.ts";
export type { VmPortFault, VmPortMove } from "./vm-switch.ts";
export type { VmBoot } from "./vm.ts";
export type { K3sCase, K3sControlCase, K3sFaultKind, K3sLossCase, K3sReturnCase } from "./k3s-tier.ts";
export { K3S_TIER_FAULTS, k3sArmProblems } from "./k3s-tier.ts";
export type { K3sBoot, K3sHold, K3sPin, K3sPod, K3sPowerOff, K3sRecord } from "./k3s.ts";
export type { Layer, LayerFacts, LayerState, Limit, RigTerm, RigTermCell } from "./layers.ts";
export { LAYERS, LAYER_FACTS, LAYER_RIG_ENV, LIMITS, RIG_TERMS, TOXIC_RIG_TERMS, layerOf, limitsOf, rigTermsOf } from "./layers.ts";
export type { Cloud, Host, Substrate, SubstrateSource } from "./substrate.ts";
export { AWS_FROM, CLOUDS, CPU_STATES, cloudOf, comparable, cpuShares, readCpu, readCpus, readHost, runCpusOf, stealShare, substrateHere, substrateKey, substrateOf, substrateOn, unpoolable } from "./substrate.ts";
export type { CpuLists, CpuState, CpuStates } from "./substrate.ts";
export type { BuildRecord, ImagePlan } from "./image.ts";
export type { ContextFile } from "./locks.ts";
export { LOCK_NAMES, cargoVersions, goVersions, jarVersions, locksOf, npmDrift, npmVersions, versionsOf } from "./locks.ts";
export type { Pinnable, RecordCode } from "./pins.ts";
export { commitProblems, DEBUG, DIRTY, imagePinProblems, manifestProblems, recordProblems } from "./pins.ts";
export type { DiskImage, DiskLab, DiskLabOptions, DiskLayerRecord, DiskPackage, DiskPinnable, DiskRecord, DiskSubject, DiskTornRecord, DiskWriterRecord } from "./disk.ts";
export { DISK_MOUNT, DISK_RECORD_FORMAT, DISK_ROOT, DISK_SUBJECT, DISK_TIER_KINDS, diskLayerCommand, diskRecordProblems, diskSubjectProblems, diskTornCommand, folderDigest, folderPackages, openDiskLab, runDiskFault } from "./disk.ts";
export {
  CLIENT_NAMES,
  PINNED,
  REPOSITORY,
  SHIPPED_CLIENTS,
  SHIPPED_NAMES,
  amqpClientImage,
  basesOf,
  buildRecordOf,
  dockerBuild,
  goHttpImage,
  grpcClientImage,
  harnessImage,
  harnessVersion,
  imageOf,
  imageProblems,
  inContext,
  mongoClientImage,
  nodeClientImage,
  nodeHttpImage,
  pgClientImage,
  hikariClientImage,
  kafkaClientImage,
  planOf,
  programOf,
  routerImage,
  servicesImage,
  shippedSource,
  subjectClient,
  subjectProblems,
  targetImageOf,
  targetSourceOf,
  unlockedManifests,
  unpinnedBases,
} from "./image.ts";
export type { GroupClient, GroupLab, GroupNetworkFault, GroupView, Stamp } from "./group.ts";
export {
  CONVERGE_MS,
  deadlineOf,
  fieldsOf,
  groupOnce,
  infoOf,
  memberConfig,
  openGroupLab,
  peersOf,
  sentinelConfig,
  subscriptionsOf,
  viewOf,
} from "./group.ts";
export { drillOnce } from "./drill.ts";
export type { OplogRead, OplogTime, RecoveryMeasured } from "./recovery.ts";
export {
  HASH_SCRIPT,
  LOSS_MARGIN,
  SEED_DOCUMENT,
  drillSpan,
  hashOf,
  highestHeld,
  memAvailableOf,
  readOplog,
  recoveryFindings,
  recoveryOf,
  roomNeeded,
  roomVoidOf,
  seedScript,
  sliceQuery,
  standaloneCommand,
  stopScript,
} from "./recovery.ts";
export type { Cut, MemberLine, ReplicaSetLab, Status } from "./replset.ts";
export {
  KEPT,
  STATUS_SCRIPT,
  STEP_DOWN,
  clockOffsetOf,
  cutOf,
  initiateScript,
  memberCommand,
  memberLineOf,
  onMonotonic,
  openReplicaSetLab,
  replicaSetArgs,
  replicaSetOnce,
  statusViewOf,
} from "./replset.ts";
export type { ClusterLab, NodeLine, StatusRow, WallStamp } from "./cluster.ts";
export {
  GIVES_AWAY,
  MONITOR_DOWN,
  clusterArgs,
  clusterConf,
  clusterCutOf,
  clusterHostsOf,
  clusterOnce,
  clusterViewOf,
  logNameOf,
  monotonicOf,
  nodeCommand,
  nodeLineOf,
  nodeNameOf,
  nodesOnMonotonic,
  openClusterLab,
  plainOf,
  restamped,
  toolJsonOf,
} from "./cluster.ts";
export type { EtcdLab, EtcdLine, StatusRow as EtcdStatusRow } from "./etcd.ts";
export {
  CHECK_TIMEOUT,
  etcdArgs,
  etcdCommand,
  etcdLineOf,
  etcdOnMonotonic,
  etcdOnce,
  etcdViewOf,
  observeMsOf,
  openEtcdLab,
  quoteLongIntegers,
  realOf,
} from "./etcd.ts";
export type { HistoryLine, HistoryMeasured, OpCounts } from "./history.ts";
export { historyOf, historyText, measureEtcd, verdictOfText } from "./history.ts";
export type { KafkaLab, KafkaMember, PartitionView } from "./kafka.ts";
export {
  KAFKA_TAIL_MS,
  bootstrapOf,
  brokerEnv,
  controllerEnv,
  envOf,
  kafkaArgs,
  kafkaCutOf,
  kafkaOnce,
  kafkaPauseOnce,
  kafkaViewOf,
  nodeIdOf,
  openKafkaLab,
  topicOf,
} from "./kafka.ts";
export type { PauseCommit, PauseReading } from "./pause.ts";
export { isFenceLine, logTimeOf, measurePause, namesGroup, pauseReady } from "./pause.ts";
export type { RunCellOptions, CellResult } from "./run.ts";
export { LINGER_MS, QUIET_MS, environmentCounts, judge, runCell, spread } from "./run.ts";
export { killOf } from "./stop.ts";
