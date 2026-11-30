// Node 24's V8 has a Sparkplug (baseline compiler) bug: the
// BaselineOutOfLinePrologue builtin leaves a stale register in the internal
// frame it pushes for its stack-guard call, and a major GC that runs from that
// call reads it as a heap pointer and segfaults (EXC_BAD_ACCESS in
// v8::internal::ClearStaleLeftTrimmedPointerVisitor::VisitRootPointers, under
// InternalFrame::Iterate). V8 fixed it in 0b94a9fd23ba ("[leaptiering] Fix
// BaselineOutOfLinePrologue builtin"); Node 24.12.0 still crashes this way. A
// test file that dies of it is reported as one failure, 'test failed' with
// signal SIGSEGV, and every test after the crash is missing: wasm_worker.test.ts,
// whose hundreds of sql.js instances keep the collector busy, died in 3 of 30
// runs on its own.
//
// The test runner does not pass V8 flags on to the process it runs each file
// in, and NODE_OPTIONS refuses --no-sparkplug, but it does pass --import on:
// so each test process turns the baseline compiler off here, before any test
// code is compiled. Only the tests run on V8; the app's engines are WebKit's
// and QuickJS.
import { setFlagsFromString } from 'node:v8';

setFlagsFromString('--no-sparkplug');
