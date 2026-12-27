const path = require('node:path');
const fs = require('node:fs');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const TerserPlugin = require('terser-webpack-plugin');
const { EnvironmentPlugin, IgnorePlugin } = require('webpack');
const { HashedManifest, cleanOutput } = require('./dev/buildOutput.cjs');
const CompressPublicAssets = require('./dev/compressPublicAssets.cjs');

const PUBLIC = path.resolve(__dirname, 'public');
// Extracted CSS modules are concatenated. A Sass BOM in the middle of that
// stylesheet invalidates the next rule (including the icon @font-face).
const sassLoader = { loader: 'sass-loader', options: { sassOptions: { charset: false } } };

module.exports = (_env, options) => {
  const outputDirectory = _env?.outputDir ? path.resolve(_env.outputDir) : PUBLIC;
  const { mode } = options;
  const production = mode === 'production';
  if (production) cleanOutput(outputDirectory);
  else fs.rmSync(outputDirectory, { recursive: true, force: true, maxRetries: 3 });

  const common = {
    mode,
    stats: 'minimal',
    // Dialog styles are scoped to `.dialog-box-container` and input styles to
    // `.custom-input`, so the order they load in between chunks does not matter.
    ignoreWarnings: [{ message: /Conflicting order[\s\S]*dialogs\/style\.scss[\s\S]*input\/style\.scss/ }],
    resolve: {
      modules: ['client', 'node_modules'],
    },
    watchOptions: {
      ignored: ['**/node_modules', '**/server', '**/public', '**/tools'],
    },
    output: {
      path: outputDirectory,
      filename: '[name].min.js',
      // Browsers keep files with a hash for good (server/lib/publicAssets.js). The entries are in the HTML by name.
      chunkFilename: production ? '[name].[contenthash:8].chunk.js' : '[name].chunk.js',
      publicPath: '/',
      assetModuleFilename: '[name][ext]',
    },
    optimization: {
      minimizer: [
        new TerserPlugin({
          extractComments: false,
        }),
      ],
    },
    plugins: [
      ...(production ? [new CompressPublicAssets()] : []),
      // The site uses Moment's built-in English locale only.
      new IgnorePlugin({ resourceRegExp: /^\.\/locale$/, contextRegExp: /moment$/ }),
      new MiniCssExtractPlugin({
        filename: '[name].css',
        chunkFilename: production ? '[id].[contenthash:8].css' : '[id].css',
      }),
      new EnvironmentPlugin({
        DEV_MODE: mode === 'development',
        RAZORPAY_ENABLED: true,
      }),
    ],
  };

  const rules = [
    {
      test: /\.md$/,
      use: ['raw-loader'],
    },
    {
      test: /\.module.(sa|sc|c)ss$/,
      use: ['raw-loader', 'postcss-loader', sassLoader],
    },
    {
      test: /\.hbs$/,
      use: ['./dev/handlebars-loader.js'],
    },
    {
      test: /\.jsx?$/,
      exclude: /(node_modules)/,
      use: ['html-tag-js/jsx/tag-loader.js', 'babel-loader'],
    },
    {
      test: /(?<!\.module)\.(sa|sc|c)ss$/,
      use: [
        {
          loader: MiniCssExtractPlugin.loader,
        },
        'css-loader',
        'postcss-loader',
        sassLoader,
      ],
    },
    {
      test: /\.(png|gif|svg|jpg|jpeg|ico|ttf|webp|eot|woff2?|mp4)(\?.*)?$/,
      type: 'asset/resource',
      generator: {
        filename: (data) => (data.filename.includes('/optimized/') ? '[name].[contenthash:8][ext]' : '[name][ext]'),
      },
    },
  ];

  const main = {
    ...common,
    plugins: [...common.plugins, ...(production ? [new HashedManifest()] : [])],
    entry: {
      main: './client/main.js',
      polyfills: './client/polyfills.js',
      consent: './client/consent.js',
    },
    module: {
      rules,
    },
  };

  const assets = {
    ...common,
    entry: {
      assets: './client/assets.js',
    },
    module: {
      rules: [
        {
          test: (file) => {
            if (/.js$/.test(file)) return false;
            return true;
          },
          type: 'asset/resource',
        },
      ],
    },
  };

  return [main, assets];
};
