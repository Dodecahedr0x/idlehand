import type { FC } from 'hono/jsx';
import type { Me, RepoCard, SelectedRepo, StoredRunReport } from '@idlehand/shared';
import { Layout } from './Layout.tsx';
import { RepoCardView, RepoGrid } from './RepoCard.tsx';
import { Browse } from './Browse.tsx';

export const Repos: FC<{
  me: Me;
  selected: SelectedRepo[];
  mine: RepoCard[];
  page: number;
  hasMore: boolean;
  reposError: string | null;
  runsFor: (fullName: string) => StoredRunReport[];
}> = ({ me, selected, mine, page, hasMore, reposError, runsFor }) => (
  <Layout me={me} title="Repos" active="repos">
    <div class="page-heading">
      <span class="eyebrow">Where your spare credits go</span>
      <h1>Repos.</h1>
      <p class="lead">Your local runner turns open pull requests, open issues, and codebase reviews in these repositories into tickets on your board.</p>
    </div>
    <section id="included" class="section">
      <div class="section-heading"><h2>Included repos <span id="included-count" class="pill">{selected.length}</span></h2><span class="muted">Used by your next local run</span></div>
      <div id="included-grid" class="grid">{selected.map((repo) => <RepoCardView repo={repo} signedIn runs={runsFor(repo.fullName)} />)}</div>
      <div id="included-empty" class="empty" hidden={selected.length > 0}><h3>Your shortlist starts here.</h3><p>Include a repository below, or <a href="#discover">search for a project</a> you’d like to support.</p></div>
    </section>
    <section id="your-repos" class="section">
      <div class="section-heading"><h2>Your repositories</h2><span class="muted">From your GitHub account</span></div>
      {reposError ? <div class="empty" role="alert"><h3>GitHub repositories are unavailable.</h3><p>Your saved list is still here. <a href={`/repos?page=${page}`}>Try loading again</a> or <a href="/login?next=%2Frepos">reconnect GitHub</a>.</p></div> : <RepoGrid repos={mine} signedIn empty={page > 1 ? 'No more repositories on this page. Go back to see earlier results.' : 'No repositories on this account yet. You can still include public projects below.'} />}
      {!reposError && (page > 1 || hasMore) ? <nav class="pager" aria-label="Repository pages">
        {page > 1 ? <a class="btn small" href={`/repos?page=${page - 1}#your-repos`}>← Previous</a> : null}
        <span class="muted" aria-current="page">Page {page}</span>
        {hasMore ? <a class="btn small" href={`/repos?page=${page + 1}#your-repos`}>Next →</a> : null}
      </nav> : null}
    </section>
    <section id="discover" class="section">
      <div class="section-heading"><div><span class="eyebrow">Open source is better together</span><h2>Find another project.</h2></div><a class="text-link" href="/popular">Explore popular repos →</a></div>
      <Browse />
    </section>
  </Layout>
);
