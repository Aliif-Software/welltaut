import { Component, lazy, Suspense, useState, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useNavigationType } from 'react-router-dom';

import { WorkspaceTools, createTraceStore } from './Inspector';
import { demos, matchDemo, type Demo } from './registry';

class DemoBoundary extends Component<{ children: ReactNode; demo: Demo; retry: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section role="alert" className="mx-auto max-w-lg space-y-4 rounded-lg border border-line bg-surface p-6">
        <h1 className="text-xl font-semibold">{this.props.demo.label} could not open</h1>
        <p>Restart this demo to reset its workspace. Your other demos will keep their edits.</p>
        <button type="button" className="mr-4 rounded-md bg-brand px-3 py-2 text-on-brand" onClick={this.props.retry}>
          Restart demo
        </button>
        <Link className="text-brand-text" to="/demos">
          All demos
        </Link>
      </section>
    );
  }
}

function Workspace({ demo, lesson, active }: { demo: Demo; lesson?: number; active: boolean }) {
  const navigate = useNavigate();
  const [trace] = useState(createTraceStore);
  const [View] = useState(() => lazy(demo.load));
  return (
    <Suspense fallback={<p role="status">Loading {demo.label}…</p>}>
      <View
        active={active}
        playgroundUrl="/playground"
        lesson={lesson}
        onLesson={(index) => {
          const next = demo.lessons[index];
          if (next && index !== lesson) navigate(demo.path + '/' + next.slug);
        }}
        onTrace={trace.record}
        renderTools={(engine, validation) => (
          <WorkspaceTools engine={engine} validation={validation} trace={trace} label={demo.label} />
        )}
      />
    </Suspense>
  );
}

function Session(props: Parameters<typeof Workspace>[0]) {
  const [attempt, restart] = useState(0);
  return (
    <div
      hidden={!props.active}
      className={
        props.demo.path === '/demos/ai-by-hand'
          ? 'w-full py-3 px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24'
          : 'mx-auto w-full max-w-[1600px] px-4 py-3 sm:px-6 lg:px-10'
      }
    >
      <DemoBoundary key={attempt} demo={props.demo} retry={() => restart(attempt + 1)}>
        <Workspace {...props} />
      </DemoBoundary>
    </div>
  );
}

// Keep one instance per visited demo. Hidden workspaces keep their engines and undo stacks in this tab only.
export function Workspaces() {
  const location = useLocation();
  const current = matchDemo(location.pathname);
  const navigation = useNavigationType();
  const [visited, remember] = useState<Record<string, number | undefined>>({});
  const path = current?.demo.path;
  // Browser history is authoritative. Only a fresh link to the base route resumes the last worksheet.
  const resume = navigation !== 'POP' && current?.lesson === undefined;
  const lesson = path && resume ? visited[path] : current?.lesson;
  if (path && (!(path in visited) || visited[path] !== lesson)) {
    remember({ ...visited, [path]: lesson });
  }
  const worksheet = resume && lesson !== undefined ? current?.demo.lessons[lesson] : undefined;
  return (
    <>
      {worksheet && <Navigate replace to={{ ...location, pathname: path + '/' + worksheet.slug }} />}
      {demos.map(
        (demo) =>
          demo.path in visited && (
            <Session key={demo.path} demo={demo} active={demo.path === path} lesson={visited[demo.path]} />
          ),
      )}
    </>
  );
}
