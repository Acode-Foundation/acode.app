/**
 * For browsers that miss something the site uses. The script in the head of server/index.hbs loads this file only then,
 * because reading all of core-js took phones longer than everything else on a page.
 * These are the additions since ES2022: browsers that can read our scripts at all have everything before that. When
 * something newer is used, add it here and to the check in index.hbs (tested).
 */
import 'core-js/stable/array/at';
import 'core-js/stable/array/find-last';
import 'core-js/stable/array/find-last-index';
import 'core-js/stable/array/to-reversed';
import 'core-js/stable/array/to-sorted';
import 'core-js/stable/array/to-spliced';
import 'core-js/stable/array/with';
import 'core-js/stable/iterator';
import 'core-js/stable/map/group-by';
import 'core-js/stable/object/group-by';
import 'core-js/stable/object/has-own';
import 'core-js/stable/promise/any';
import 'core-js/stable/promise/with-resolvers';
import 'core-js/stable/set';
import 'core-js/stable/string/at';
import 'core-js/stable/string/replace-all';
import 'core-js/stable/structured-clone';
import 'core-js/stable/typed-array/at';
import 'core-js/stable/url-search-params';
