'use strict';

const fs = require('node:fs');
const path = require('node:path');
const data = require('./nba-data');
const daily = require('./nba-daily');
const { modelConfig, projectMatchup } = require('./nba-projection');
const publish = require('./nba-publish');

function cutoffFor(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must be YYYY-MM-DD');
    const midnight = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) {
        throw new Error('Invalid reconstruction date');
    }
    const target = midnight + (11 * 60 + 34) * 60000;
    let timestamp = target;
    for (let i = 0; i < 2; i++) {
        const parts = daily.easternParts(new Date(timestamp));
        const observed = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
        timestamp += target - observed;
    }
    return timestamp;
}

async function reconstruct({ root = __dirname, date, now = new Date(), provider = data, env = process.env } = {}) {
    if (!Number.isFinite(now.getTime())) throw new Error('Invalid current time');
    const today = daily.easternDate(now);
    if (!date) date = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const cutoff = cutoffFor(date);
    if (date >= today) throw new Error('Reconstruction date must be before today in Eastern time');
    const config = modelConfig(env);
    if (config.usesFallback) throw new Error('Reconstruction requires all configured projection secrets');
    const state = daily.readState(root);
    if (state.issues.some(issue => issue.date === date)) throw new Error(`An issue already exists for ${date}`);
    const season = daily.seasonStart(date);
    const previous = state.issues.filter(issue => issue.season === season && !issue.reconstructed && issue.date < date)
        .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!previous) throw new Error(`No earlier numbered issue exists for season ${season}`);
    const used = new Set(state.issues.filter(issue => issue.season === season && issue.number === previous.number)
        .map(issue => issue.suffix));
    const suffix = 'bcdefghijklmnopqrstuvwxyz'.split('').find(letter => !used.has(letter));
    if (!suffix) throw new Error(`No reconstruction suffix remains for issue ${previous.number}`);
    const events = (await provider.scoreboard(date)).filter(event =>
        [2, 3].includes(event.season?.type) && daily.easternDate(new Date(event.date)) === date &&
        Date.parse(event.date) > cutoff);
    if (!events.length) throw new Error(`No games available after the reconstruction cutoff on ${date}`);
    const games = events.map(data.parseMatchup);
    if (new Set(games.map(game => game.id)).size !== games.length) throw new Error('Duplicate ESPN events in scoreboard');
    const teams = new Map(games.flatMap(game => [game.away, game.home]).map(team => [team.id, team]));
    await Promise.all([...teams.values()].map(async team => {
        team.stats = await provider.teamStats(team.id, season, cutoff);
    }));
    await Promise.all(games.map(async game => {
        game.away.record = null;
        game.home.record = null;
        game.away.stats = teams.get(game.away.id).stats;
        game.home.stats = teams.get(game.home.id).stats;
        game.projection = projectMatchup(game.away.stats, game.home.stats, config);
        const result = await provider.reconstructionData(game);
        if (!result.final) throw new Error(`Game ${game.id} is not final; reconstruction was not published`);
        game.final = result.final;
        const scoreboardOdds = game.odds;
        game.odds = { ...result.odds };
        for (const field of ['spread', 'total']) {
            if (game.odds[field] === null && scoreboardOdds[field] !== null) {
                game.odds[field] = scoreboardOdds[field];
                if (!game.odds.source) game.odds.source = scoreboardOdds.source;
                else if (scoreboardOdds.source && !game.odds.source.split(' / ').includes(scoreboardOdds.source)) {
                    game.odds.source += ` / ${scoreboardOdds.source}`;
                }
            }
        }
    }));
    const template = fs.readFileSync(path.join(root, 'nba-template.htm'), 'utf8');
    const issue = { season, number: previous.number, suffix, date, games, archived: true,
        reconstructed: true, template, model_source: 'configured' };
    const name = publish.issueName(issue);
    const canonical = path.join(root, name);
    const archive = path.join(root, 'archives', String(season), name);
    if (fs.existsSync(canonical) || fs.existsSync(archive)) throw new Error(`Refusing to overwrite ${name}`);
    const original = publish.renderIssue(template, { ...issue, games: games.map(game => ({ ...game, final: null })) });
    const final = publish.renderIssue(template, issue, '../../');
    issue.canonical_hash = publish.hash(original);
    issue.archive_hash = publish.hash(final);
    state.issues.push(issue);
    const index = publish.renderSeasonIndex(season, state.issues);
    const archivesIndex = publish.renderArchivesIndex(state.issues);
    publish.writeAtomic(canonical, original);
    publish.writeAtomic(archive, final);
    publish.writeAtomic(path.join(root, 'archives', String(season), 'index.html'), index);
    publish.writeAtomic(path.join(root, 'archives', 'index.html'), archivesIndex);
    publish.writeAtomic(path.join(root, 'nba_rotation_state.json'), `${JSON.stringify(state, null, 2)}\n`);
    console.log(`Reconstructed ${name} for ${date} with ${games.length} games`);
}

if (require.main === module) {
    reconstruct({ date: process.env.RECONSTRUCTION_DATE }).catch(error => {
        console.error(`NBA reconstruction failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { cutoffFor, reconstruct };
