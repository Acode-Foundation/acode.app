import './style.scss';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import select from 'components/dialogs/select';
import ActionMenu from 'components/actionMenu';
import AdSense from 'components/adsense';
import EditorType from 'components/editorType';
import PluginStatus from 'components/pluginStatus';
import { formatCompactNumber, formatExactNumber } from 'lib/formatNumber';
import { calcRating, getLoggedInUser, hideLoading, showLoading } from 'lib/helpers';
import { pluginIcon } from 'lib/pluginIcon';
import Router from 'lib/Router';
import { since } from 'lib/relativeTime';

const PAGE_SIZE = 30;
const AD_POSITIONS = [2, 15, 28];

export default async function Plugins({ user, orderBy, status, name, editor, owned, price }) {
  const el = <div className='plugins' data-msg='loading...' />;
  const loadMore = (
    <button type='button' className='load-more' onclick={() => loadPage(page + 1)}>
      Load more
    </button>
  );
  // Fetch the next page as the button nears the viewport; the button stays as a manual fallback.
  const observer = 'IntersectionObserver' in window && new IntersectionObserver(onIntersect, { rootMargin: '600px 0px' });
  const params = new URLSearchParams();
  let page = 1;
  let count = 0;
  let wasConnected = false;

  if (user) {
    params.set('user', user);
  }

  if (status !== undefined) {
    params.set('status', status);
  }

  if (name) {
    params.set('name', name);
  }

  if (editor) {
    params.set('supported_editor', editor);
  }

  if (orderBy) {
    params.set('orderBy', orderBy);
  }

  if (owned) {
    params.set('owned', owned);
  }

  if (price) {
    params.set('price', price);
  }

  params.set('limit', PAGE_SIZE);

  try {
    showLoading();
    await loadPage(1);
  } finally {
    hideLoading();
  }

  return el;

  /** @param {IntersectionObserverEntry[]} entries */
  function onIntersect([entry]) {
    if (el.isConnected) {
      wasConnected = true;
    } else if (wasConnected) {
      // The list was replaced or the page changed, so stop watching the detached button.
      observer.disconnect();
      return;
    }

    if (entry.isIntersecting && !loadMore.disabled) loadPage(page + 1);
  }

  async function loadPage(nextPage) {
    loadMore.disabled = true;
    loadMore.textContent = 'Loading...';

    try {
      params.set('page', nextPage);
      const res = await fetch(`/api/plugin?${params}`);
      const { isAdmin, id: userId } = (await getLoggedInUser()) || {};
      const plugins = await res.json();
      if (plugins.error) throw new Error(plugins.error);

      page = nextPage;
      loadMore.remove();
      el.setAttribute('data-msg', 'No plugins found. :(');
      for (const plugin of plugins) {
        // Ads are placed by position in the whole list, so later pages keep the same rhythm.
        if (AD_POSITIONS.includes(count) || (count > 33 && Math.random() < 0.1)) {
          el.append(<AdSense className='plugin' style={{ position: 'relative' }} />);
        }
        el.append(<Plugin {...plugin} isAdmin={isAdmin} userId={userId} />);
        count++;
      }

      // A short page means there is nothing left to fetch.
      if (plugins.length === PAGE_SIZE) {
        el.append(loadMore);
        if (observer) {
          // Re-observing reports the current state, so a page that doesn't fill the screen keeps loading.
          observer.unobserve(loadMore);
          observer.observe(loadMore);
        }
      } else if (observer) {
        observer.disconnect();
      }
    } catch (error) {
      if (count) {
        // Keep the button so a failed "load more" can be retried.
        alert('Error', error.message);
      } else {
        el.append(
          <div className='error'>
            <h2>{error.message}</h2>
          </div>,
        );
      }
    } finally {
      loadMore.disabled = false;
      loadMore.textContent = 'Load more';
    }
  }
}

function Plugin({
  id,
  name,
  price,
  owned,
  status_text,
  userId,
  version,
  isAdmin,
  downloads,
  currencySymbol,
  votes_up: upVotes,
  created_at: createdAt,
  user_id: pluginUser,
  votes_down: downVotes,
  comment_count: comments,
  supported_editor: editorType,
  package_updated_at: updatedAt,
}) {
  return (
    <a href={`/plugin/${id}`} className='plugin google-anno-skip'>
      <div className='plugin-head'>
        <EditorType type={editorType} />
        <span>{updatedAt ? `Updated ${since(updatedAt)}` : ''}</span>
        <Actions id={id} name={name} isAdmin={isAdmin} user={userId} pluginsUser={pluginUser} />
      </div>
      <img className='plugin-icon' {...pluginIcon(id, 96)} alt='' width='96' height='96' loading='lazy' decoding='async' />
      <h2>{name}</h2>
      <div className='plugin-facts'>
        <Price price={price} currencySymbol={currencySymbol} owned={owned} />
        <span>v{version}</span>
        <PluginStatus status={status_text} id={id} version={version} createdAt={createdAt} name={name} />
      </div>
      <div className='plugin-facts'>
        <Stat icon='download' title={`${formatExactNumber(downloads)} downloads`} text={formatCompactNumber(downloads)} />
        <Stat icon='thumb_up' title='Rating' text={calcRating(upVotes, downVotes)} />
        {comments > 0 && <Stat icon='chat_bubble' title='Reviews' text={formatCompactNumber(comments)} />}
      </div>
    </a>
  );
}

function Price({ price, currencySymbol, owned }) {
  if (!price) return <span>Free</span>;
  if (!owned) return <span>{`${currencySymbol}${price}`}</span>;
  return <Stat icon='check_circle' text='Owned' />;
}

function Stat({ icon, title = '', text }) {
  return (
    <span title={title}>
      <span className={`icon ${icon}`} aria-hidden='true' />
      {text}
    </span>
  );
}

/**
 * Ask for confirmation and delete a plugin, reloading the page on success.
 * @param {string} id
 */
export async function deletePlugin(id) {
  const loggedInUser = await getLoggedInUser();
  let mode = 'soft';
  if (loggedInUser.isAdmin) {
    mode = await select('Delete mode', ['soft', 'hard']);
    if (!mode) {
      return;
    }
  }

  const confirmation = await confirm('Delete plugin', 'Are you sure you want to delete this plugin?');
  if (!confirmation) {
    return;
  }

  try {
    showLoading();
    const res = await fetch(`/api/plugin/${id}?mode=${mode}`, {
      method: 'DELETE',
    });
    const data = await res.json();
    if (data.error) {
      alert('Error', data.error);
      return;
    }

    Router.reload();
  } catch (error) {
    alert('Error', error.message);
  } finally {
    hideLoading();
  }
}

/** What the owner of a plugin, or an admin, can do with it. */
function Actions({ user, pluginsUser, id, name, isAdmin }) {
  const isOwner = Boolean(user) && user === pluginsUser;
  if (!isOwner && !isAdmin) return null;
  const actions = [{ icon: 'delete', text: 'Delete', danger: true, onclick: () => deletePlugin(id) }];
  if (isOwner) actions.unshift({ icon: 'create', text: 'Edit', onclick: () => Router.loadUrl(`/publish?mode=update&id=${id}`) });
  return <ActionMenu label={`Actions for ${name}`} actions={actions} />;
}
