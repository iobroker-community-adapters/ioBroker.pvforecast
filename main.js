'use strict';

const utils = require('@iobroker/adapter-core');
const moment = require('moment');
const axios = require('axios').default;
const solcast = require(`${__dirname}/lib/solcast`);
const pvnode = require(`${__dirname}/lib/pvnode`);
const { PvforecastDeviceManagement, getPlantOptions } = require(`${__dirname}/lib/deviceManagement`);
const CronJob = require('cron').CronJob;

let globalunit = 1000;

const TYPE_ENERGY = 'energy';
const TYPE_POWER = 'power';

const STEP_FULL = 'full';
const STEP_HALF = 'half';
const STEP_QUARTER = 'quarter';
const MAX_FORECAST_DAY_OFFSET = 6; // today + 6 days = 7 forecast days

async function asyncForEach(array, callback) {
    for (let index = 0; index < array.length; index++) {
        await callback(array[index], index, array);
    }
}

class Pvforecast extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    constructor(options) {
        super({
            ...options,
            name: 'pvforecast',
            useFormatDate: true,
        });

        this.dataUpdateInProgess = false;
        this.globalEveryHour = {};

        this.reqInterval = 60;
        this.hasApiKey = false;

        this.timeZone = 'Europe/Berlin';
        this.pvLongitude = undefined;
        this.pvLatitude = undefined;

        this.updateServiceDataTimeout = null;
        this.updateActualDataCron = null;
        this.pvnodeServiceDataFetched = false;
        this.pvnodePlantFetchIndex = 0;
        this.pvnodeNextFetchDelay = null;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));

        this.deviceManagement = new PvforecastDeviceManagement(this);
    }

    async onReady() {
        this.logSensitive(`instance config: ${JSON.stringify(this.config)}`);

        this.pvLongitude = this.config.longitude;
        this.pvLatitude = this.config.latitude;

        if (
            (!this.pvLongitude && this.pvLongitude !== 0) ||
            isNaN(this.pvLongitude) ||
            (!this.pvLatitude && this.pvLatitude !== 0) ||
            isNaN(this.pvLatitude)
        ) {
            this.log.debug('[onReady] longitude and/or latitude not set, loading system configuration');

            // Check system values
            if (this.longitude && this.latitude) {
                this.pvLongitude = this.longitude;
                this.pvLatitude = this.latitude;

                this.log.info(`using system latitude: ${this.pvLatitude} longitude: ${this.pvLongitude}`);
            }
        }

        if (
            this.pvLongitude == '' ||
            typeof this.pvLongitude == 'undefined' ||
            isNaN(this.pvLongitude) ||
            this.pvLatitude == '' ||
            typeof this.pvLatitude == 'undefined' ||
            isNaN(this.pvLatitude)
        ) {
            this.log.error('Please set the longitude and latitude in the adapter (or system) configuration!');
            return;
        }

        if (
            this.config.service === 'solcast' &&
            (typeof this.config.devicesSolcast === 'undefined' || !this.config.devicesSolcast.length)
        ) {
            this.log.error('Please set at least one solcast device in the adapter configuration!');
            return;
        } else if (
            this.config.service !== 'solcast' &&
            (typeof this.config.devices === 'undefined' || !this.config.devices.length)
        ) {
            this.log.error('Please set at least one device in the adapter configuration!');
            return;
        }

        try {
            const plantArray = this.getPlantConfigData();

            // Validate plants
            await asyncForEach(plantArray, async plant => {
                if (!plant.name) {
                    throw new Error(`Invalid device configuration: Found plant without name`);
                }

                if (this.config.service === 'solcast') {
                    if (!plant.resourceId || plant.resourceId === 'xxxx-xxxx-xxxx-xxxx') {
                        throw new Error(`Invalid device configuration: Found plant without resource id`);
                    }
                } else if (this.config.service === 'pvnode' && this.config.pvnodeV2) {
                    // V2 mode: all PV config is encoded in the site_id on the pvnode portal
                } else {
                    if (isNaN(plant.azimuth)) {
                        throw new Error(`Invalid device configuration: Found plant without azimuth`);
                    }

                    if (isNaN(plant.tilt)) {
                        throw new Error(`Invalid device configuration: Found plant with incorrect tilt`);
                    }

                    if (!plant.peakpower || isNaN(plant.peakpower) || plant.peakpower < 0) {
                        throw new Error(`Invalid device configuration: Found plant without peak power`);
                    }
                }

                if (this.config.influxinstace) {
                    const cleanPlantId = this.cleanNamespace(plant.name);

                    this.log.info(
                        `InfluxDB logging is enabled - forecast for plant "${plant.name}" will be available @ "${this.namespace}.plants.${cleanPlantId}.power"`,
                    );
                }
            });

            if (this.config.influxinstace) {
                this.log.info(
                    `InfluxDB logging is enabled - forecast summary will be available @ "${this.namespace}.summary.power"`,
                );
            }

            // Get list of valid plants by configuration
            const plantsKeep = plantArray.map(d => `${this.namespace}.plants.${this.cleanNamespace(d.name)}`);

            // Delete plants which are not configured (anymore)
            const allDevices = await this.getDevicesAsync();
            const plantDevices = allDevices.filter(p => p._id.startsWith(`${this.namespace}.plants.`));
            this.log.debug(
                `Existing plant devices: ${JSON.stringify(plantDevices)} - configured: ${JSON.stringify(plantsKeep)}`,
            );

            await asyncForEach(plantDevices, async deviceObj => {
                if (!plantsKeep.includes(deviceObj._id)) {
                    await this.delObjectAsync(deviceObj._id, { recursive: true });
                    this.log.info(`Deleted plant with id: "${deviceObj._id}" - (not found in configuration)`);
                }
            });
        } catch (err) {
            this.log.error(err);
            return;
        }

        if (!this.config.interval || this.config.interval < 60) {
            this.reqInterval = 60 * 60 * 1000;
            this.log.warn(
                'The interval is set to less than 60 minutes. Please set a higher value in the adapter configuration!',
            );
        } else {
            this.log.debug(`The interval is set to ${this.config.interval} minutes`);
            this.reqInterval = this.config.interval * 60 * 1000;
        }

        // Check if API key is configured
        if (typeof this.config.apiKey !== 'undefined' && this.config.apiKey !== '') {
            this.hasApiKey = true;
        } else {
            this.config.apiKey = '';
        }

        if (this.config.service === 'solcast' && !this.hasApiKey) {
            this.log.error('Please set the API key for Solcast in the adapter configuration!');
            return;
        }

        if (this.config.service == 'spa' && (!this.hasApiKey || this.config.apiKey.length < 20)) {
            this.log.error('Please set the API key for SolarPredictionAPI in the adapter configuration!');
            return;
        }

        if (this.config.service === 'pvnode' && !this.hasApiKey) {
            this.log.error('Please set the API key for pvnode in the adapter configuration!');
            return;
        }

        if (this.config.service === 'pvnode') {
            if (this.config.pvnodeV2) {
                if (!this.config.pvnodeSiteId) {
                    this.log.error(
                        '[pvnode] API v2 is enabled but no Site-ID is configured. Please enter the pvnode Site-ID in the adapter configuration!',
                    );
                    return;
                }
                this.log.info(`[pvnode] Using API v2 with site ID: ${this.config.pvnodeSiteId}`);
            } else {
                this.log.warn(
                    '[pvnode] Using API v1 (deprecated). Enable "pvnode API v2" and enter your Site-ID to switch to v2. pvnode will shut down v1 on 2026-12-31.',
                );
            }

            // Auto-set poll interval based on subscription tier (applies to v1 and v2)
            const tier = this.config.pvnodeTier || 'free';
            if (tier === 'plus') {
                this.reqInterval = 10 * 60 * 1000;
                this.log.info('[pvnode] Poll interval auto-set to 10 min (Plus tier — nowcasting)');
            } else if (tier === 'light') {
                this.reqInterval = 60 * 60 * 1000;
                this.log.info('[pvnode] Poll interval auto-set to 60 min (Light tier)');
            } else {
                this.reqInterval = 24 * 60 * 60 * 1000;
                this.log.info('[pvnode] Poll interval auto-set to 24 h (Free tier)');
            }
        }

        if (this.config.watt_kw) {
            globalunit = 1;
        }

        if (this.hasApiKey && this.config.service === 'forecastsolar' && this.config.weatherEnabled) {
            this.log.info(
                'Weather data is enabled in configuration - a professional account is required to request weather information',
            );
        }

        await this.subscribeStatesAsync('plants.*');

        await this.createAndDeleteStates();
        await this.updateServiceDataInterval();
        await this.updateActualDataInterval();

        try {
            this.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
            this.log.info(`Starting internal update cron (every 15 Minutes) for timezone: ${this.timeZone}`);
        } catch {
            this.log.warn(`Unable to get system timezone - fallback to Europe/Berlin`);
        }

        this.updateActualDataCron = new CronJob(
            '*/15 * * * *',
            () => this.updateActualDataInterval(),
            () => this.log.debug('stopped updateActualDataInterval'),
            true,
            this.timeZone,
        );
        this.log.debug(`[updateActualDataCron] next execution: ${this.updateActualDataCron.nextDate()}`);
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    onStateChange(id, state) {
        if (state && !state.ack) {
            this.log.debug(`state ${id} changed: ${state.val} (ack = ${state.ack})`);

            if (id.startsWith(this.namespace)) {
                this.getForeignObjectAsync(id)
                    .then(obj => {
                        if (obj?.native?.resetId) {
                            this.log.debug(`state "${id}" changed - resetting "${obj.native.resetId}" to 0`);
                            return this.setState(obj.native.resetId, { val: 0, ack: true });
                        }
                    })
                    .then(() => {
                        this.updateServiceDataInterval();
                    })
                    .catch(err => {
                        this.log.error(err);
                    });
            }
        }
    }

    async updateServiceDataInterval() {
        if (this.updateServiceDataTimeout) {
            this.clearTimeout(this.updateServiceDataTimeout);
        }

        await this.updateServiceData();
        await this.updateServiceWeatherData();

        if (this.config.service === 'solcast') {
            this.reqInterval = moment().startOf('day').add(1, 'days').add(1, 'hours').valueOf() - moment().valueOf();
            this.log.debug(`updateServiceDataInterval (solcast) - next service refresh in ${this.reqInterval}ms`);
        }

        let nextRefresh = this.reqInterval;
        if (this.config.service === 'pvnode') {
            // If a request was skipped because the stored data is still current,
            // schedule the next request when the data becomes outdated
            if (this.pvnodeNextFetchDelay !== null) {
                nextRefresh = this.pvnodeNextFetchDelay;
                this.pvnodeNextFetchDelay = null;
            }
            this.log.debug(`updateServiceDataInterval (pvnode) - next service refresh in ${nextRefresh}ms`);
        }

        this.updateServiceDataTimeout = this.setTimeout(async () => {
            this.updateServiceDataTimeout = null;
            await this.updateServiceDataInterval();
        }, nextRefresh);
    }

    prepareData(data) {
        return Object.keys(data)
            .map(timeStr => {
                const timeObj = moment(timeStr);
                const minute = timeObj.minute();
                let customFormat = 'HH:mm:ss';

                if (this.config.everyhourStepsize === STEP_FULL) {
                    // :00
                    customFormat = 'HH:00:00';
                } else if (this.config.everyhourStepsize === STEP_HALF) {
                    // :00, :30
                    if (minute >= 30) {
                        customFormat = 'HH:30:00';
                    } else if (minute >= 0) {
                        customFormat = 'HH:00:00';
                    }
                } else if (this.config.everyhourStepsize === STEP_QUARTER) {
                    // :00, :15, :30, :45
                    if (minute >= 45) {
                        customFormat = 'HH:45:00';
                    } else if (minute >= 30) {
                        customFormat = 'HH:30:00';
                    } else if (minute >= 15) {
                        customFormat = 'HH:15:00';
                    } else if (minute >= 0) {
                        customFormat = 'HH:00:00';
                    }
                }

                return { date: timeObj.format(`YYYY-MM-DD ${customFormat}`), value: data[timeStr] };
            })
            .reduce((resultObj, dateObj) => {
                const { date, value } = dateObj;

                if (Object.prototype.hasOwnProperty.call(resultObj, date)) {
                    resultObj[date] += value;
                    return resultObj;
                }
                return { ...resultObj, [date]: value };
            }, {});
    }

    getPlantConfigData() {
        return (this.config.service === 'solcast' ? this.config.devicesSolcast : this.config.devices) || [];
    }

    /**
     * Determine the pvnode forecast_days parameter, clamped to the selected tier's limit.
     * Free tier is capped at 2 days (today + tomorrow); Light/Plus are capped at 7 days.
     */
    getPvnodeForecastDays() {
        const isFree = (this.config.pvnodeTier || 'free') === 'free';
        const maxDays = isFree ? 2 : 7;
        const requested = this.config.pvnodeForecastDays || (isFree ? 2 : 7);
        return Math.min(Math.max(requested, 1), maxDays);
    }

    /**
     * Day offsets (relative to today) for which additional daily energy states are created.
     * Today (0) and tomorrow (1) always exist - additional days are only available for pvnode
     * when more than 2 forecast days are requested (Light/Plus tier).
     *
     * @returns {number[]} e.g. [2, 3, 4, 5, 6] for 7 forecast days
     */
    getAdditionalForecastDayOffsets() {
        const forecastDays = this.config.service === 'pvnode' ? this.getPvnodeForecastDays() : 2;
        const offsets = [];
        for (let offset = 2; offset < forecastDays; offset++) {
            offsets.push(offset);
        }
        return offsets;
    }

    /**
     * Create the daily energy states (in X days) which are covered by the forecast
     * and delete the ones which are no longer available.
     *
     * @param {string} prefix - e.g. "plants.xyz.energy" or "summary.energy"
     */
    async createAndDeleteForecastDayStates(prefix) {
        const offsets = this.getAdditionalForecastDayOffsets();

        for (let offset = 2; offset <= MAX_FORECAST_DAY_OFFSET; offset++) {
            const id = `${prefix}.day${offset}`;

            if (offsets.includes(offset)) {
                await this.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: {
                        name: {
                            en: `Estimated energy (in ${offset} days)`,
                            de: `Geschätzte Energie (in ${offset} Tagen)`,
                            ru: `Расчётная энергия (через ${offset} дн.)`,
                            pt: `Energia estimada (em ${offset} dias)`,
                            nl: `Geschatte energie (over ${offset} dagen)`,
                            fr: `Énergie estimée (dans ${offset} jours)`,
                            it: `Energia stimata (tra ${offset} giorni)`,
                            es: `Energía estimada (en ${offset} días)`,
                            pl: `Szacowana energia (za ${offset} dni)`,
                            uk: `Розрахункова енергія (через ${offset} дн.)`,
                            'zh-cn': `预计发电量（${offset} 天后）`,
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.extendObjectAsync(id, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                    },
                });
            } else {
                const obj = await this.getObjectAsync(id);
                if (obj) {
                    await this.delObjectAsync(id);
                    this.log.debug(`[createAndDeleteForecastDayStates] deleted "${id}" (not covered by forecast)`);
                }
            }
        }
    }

    /**
     * Create the hourly states (hoursDay2 ... hoursDay6) of the additional forecast days
     * and delete the ones which are no longer available (or if hourly states are disabled).
     *
     * @param {string} prefix - e.g. "plants.xyz" or "summary"
     */
    async createAndDeleteForecastDayHoursStates(prefix) {
        const offsets = this.config.everyhourEnabled ? this.getAdditionalForecastDayOffsets() : [];

        for (let offset = 2; offset <= MAX_FORECAST_DAY_OFFSET; offset++) {
            for (const type of [TYPE_ENERGY, TYPE_POWER]) {
                const id = `${prefix}.${type}.hoursDay${offset}`;

                if (offsets.includes(offset)) {
                    await this.createHoursStates(type, id);
                } else {
                    const obj = await this.getObjectAsync(id);
                    if (obj) {
                        await this.delObjectAsync(id, { recursive: true });
                        this.log.debug(
                            `[createAndDeleteForecastDayHoursStates] deleted "${id}" (not covered by forecast)`,
                        );
                    }
                }
            }
        }
    }

    async updateActualDataInterval() {
        const todaysDate = moment().date();
        const tomorrowDate = moment().add(1, 'days').date();

        this.log.debug(`[updateActualDataInterval] starting update (today: ${todaysDate}, tomorrow: ${tomorrowDate})`);

        const plantArray = this.getPlantConfigData();

        const jsonDataSummary = [];
        const jsonDataSummaryClearsky = [];
        const jsonDataSummaryTemp = {};
        const jsonDataSummaryWeatherCode = {};
        const jsonDataSummaryMin = {};
        const jsonDataSummaryMax = {};
        const jsonTableSummary = [];
        const jsonGraphSummary = [];
        const jsonGraphLabelSummary = [];

        this.globalEveryHour = {};

        let totalPowerNow = 0;
        const totalPowerInstalled = plantArray.reduce(
            (totalInstalled, plant) => totalInstalled + plant.peakpower * 1000,
            0,
        );

        let totalEnergyNow = 0;
        let totalEnergyNowUntilEndOfDay = 0;
        let totalEnergyToday = 0;
        let totalEnergyTomorrow = 0;

        const additionalDayOffsets = this.getAdditionalForecastDayOffsets();
        // Hourly states of additional forecast days (hoursDay2 ... hoursDay6)
        const additionalHourDays = additionalDayOffsets.map(offset => ({
            channel: `hoursDay${offset}`,
            dayOfMonth: moment().add(offset, 'days').date(),
        }));
        const totalEnergyDays = {};
        for (const offset of additionalDayOffsets) {
            totalEnergyDays[offset] = 0;
        }

        await asyncForEach(plantArray, async (plant, index) => {
            const cleanPlantId = this.cleanNamespace(plant.name);
            const plantPowerInstalled = plant.peakpower * 1000; // kWp => Wp

            this.globalEveryHour[cleanPlantId] = [];

            const serviceDataState = await this.getStateAsync(`plants.${cleanPlantId}.service.data`);
            if (serviceDataState && serviceDataState.val) {
                try {
                    const data = JSON.parse(serviceDataState.val);

                    // cancel if no data
                    if (typeof data === 'undefined') {
                        return;
                    }

                    this.log.debug(
                        `[updateActualDataInterval] current service data for plants.${cleanPlantId}.service.data ("${plant.name}"): ${JSON.stringify(data)}`,
                    );

                    const mappedWattHoursPeriod = this.prepareData(data.watt_hours_period);

                    this.log.debug(
                        `[updateActualDataInterval] prepared energy data for plants.${cleanPlantId}.energy.*: ${JSON.stringify(mappedWattHoursPeriod)}`,
                    );

                    for (const time in mappedWattHoursPeriod) {
                        if (this.config.everyhourEnabled) {
                            await this.saveEveryHour(
                                TYPE_ENERGY,
                                cleanPlantId,
                                `plants.${cleanPlantId}.energy.hoursToday`,
                                todaysDate,
                                time,
                                mappedWattHoursPeriod[time] / globalunit,
                            );
                            await this.saveEveryHour(
                                TYPE_ENERGY,
                                cleanPlantId,
                                `plants.${cleanPlantId}.energy.hoursTomorrow`,
                                tomorrowDate,
                                time,
                                mappedWattHoursPeriod[time] / globalunit,
                            );
                            for (const { channel, dayOfMonth } of additionalHourDays) {
                                await this.saveEveryHour(
                                    TYPE_ENERGY,
                                    cleanPlantId,
                                    `plants.${cleanPlantId}.energy.${channel}`,
                                    dayOfMonth,
                                    time,
                                    mappedWattHoursPeriod[time] / globalunit,
                                );
                            }
                        }

                        // add to InfluxDB
                        // await this.addToInfluxDB(`plants.${cleanPlantId}.energy`, moment(time).valueOf(), mappedWattHoursPeriod[time] / globalunit);
                    }

                    for (const time in data.watts) {
                        if (this.config.everyhourEnabled) {
                            await this.saveEveryHour(
                                TYPE_POWER,
                                cleanPlantId,
                                `plants.${cleanPlantId}.power.hoursToday`,
                                todaysDate,
                                time,
                                data.watts[time] / globalunit,
                            );
                            await this.saveEveryHour(
                                TYPE_POWER,
                                cleanPlantId,
                                `plants.${cleanPlantId}.power.hoursTomorrow`,
                                tomorrowDate,
                                time,
                                data.watts[time] / globalunit,
                            );
                            for (const { channel, dayOfMonth } of additionalHourDays) {
                                await this.saveEveryHour(
                                    TYPE_POWER,
                                    cleanPlantId,
                                    `plants.${cleanPlantId}.power.${channel}`,
                                    dayOfMonth,
                                    time,
                                    data.watts[time] / globalunit,
                                );
                            }
                        }

                        // add to InfluxDB
                        await this.addToInfluxDB(
                            `plants.${cleanPlantId}.power`,
                            moment(time).valueOf(),
                            data.watts[time] / globalunit,
                        );
                    }

                    const powerNow =
                        Object.keys(data.watts)
                            .filter(timeStr => moment(timeStr).valueOf() < moment().valueOf())
                            .map(key => data.watts[key])
                            .pop() || 0;

                    const energyToday = data.watt_hours_day[moment().format('YYYY-MM-DD')];
                    const energyTomorrow = data.watt_hours_day[moment().add(1, 'days').format('YYYY-MM-DD')];
                    const energyNow =
                        Object.keys(data.watt_hours)
                            .filter(timeStr => moment(timeStr).valueOf() < moment().valueOf())
                            .map(key => data.watt_hours[key])
                            .pop() || 0;
                    const energyNowUntilEndOfDay = Object.keys(mappedWattHoursPeriod)
                        .filter(timeStr => {
                            const m = moment(timeStr);
                            return m.valueOf() >= moment().valueOf() && todaysDate === m.date();
                        })
                        .reduce((total, timeStr) => total + mappedWattHoursPeriod[timeStr], 0);

                    totalPowerNow += powerNow;
                    totalEnergyNow += energyNow;
                    totalEnergyNowUntilEndOfDay += energyNowUntilEndOfDay;
                    totalEnergyToday += energyToday;
                    totalEnergyTomorrow += energyTomorrow;

                    await this.setStateChangedAsync(`plants.${cleanPlantId}.power.now`, {
                        val: Number(powerNow / globalunit),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`plants.${cleanPlantId}.power.installed`, {
                        val: Number(plantPowerInstalled / globalunit),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`plants.${cleanPlantId}.energy.now`, {
                        val: Number(energyNow / globalunit),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`plants.${cleanPlantId}.energy.nowUntilEndOfDay`, {
                        val: Number(energyNowUntilEndOfDay / globalunit),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`plants.${cleanPlantId}.energy.today`, {
                        val: Number(energyToday / globalunit),
                        ack: true,
                    });
                    await this.setStateChangedAsync(`plants.${cleanPlantId}.energy.tomorrow`, {
                        val: Number(energyTomorrow / globalunit),
                        ack: true,
                    });
                    for (const offset of additionalDayOffsets) {
                        const energyDay = data.watt_hours_day[moment().add(offset, 'days').format('YYYY-MM-DD')] ?? 0;
                        totalEnergyDays[offset] += energyDay;

                        await this.setStateChangedAsync(`plants.${cleanPlantId}.energy.day${offset}`, {
                            val: Number(energyDay / globalunit),
                            ack: true,
                        });
                    }

                    await this.setStateChangedAsync(`plants.${cleanPlantId}.name`, { val: plant.name, ack: true });

                    if (this.config.everyhourEnabled) {
                        await this.saveEveryHourEmptyStates(
                            TYPE_ENERGY,
                            cleanPlantId,
                            `plants.${cleanPlantId}.energy.hoursToday`,
                            todaysDate,
                        );
                        await this.saveEveryHourEmptyStates(
                            TYPE_ENERGY,
                            cleanPlantId,
                            `plants.${cleanPlantId}.energy.hoursTomorrow`,
                            tomorrowDate,
                        );

                        await this.saveEveryHourEmptyStates(
                            TYPE_POWER,
                            cleanPlantId,
                            `plants.${cleanPlantId}.power.hoursToday`,
                            todaysDate,
                        );
                        await this.saveEveryHourEmptyStates(
                            TYPE_POWER,
                            cleanPlantId,
                            `plants.${cleanPlantId}.power.hoursTomorrow`,
                            tomorrowDate,
                        );

                        for (const { channel, dayOfMonth } of additionalHourDays) {
                            await this.saveEveryHourEmptyStates(
                                TYPE_ENERGY,
                                cleanPlantId,
                                `plants.${cleanPlantId}.energy.${channel}`,
                                dayOfMonth,
                            );
                            await this.saveEveryHourEmptyStates(
                                TYPE_POWER,
                                cleanPlantId,
                                `plants.${cleanPlantId}.power.${channel}`,
                                dayOfMonth,
                            );
                        }
                    }

                    // JSON Data
                    const jsonData = [];
                    const hasPvnodeData = this.config.service === 'pvnode' && data.watts_clearsky;
                    for (const time in data.watts) {
                        const power = data.watts[time] / globalunit;
                        const timestamp = moment(time).valueOf();

                        const entry = {
                            t: timestamp,
                            y: power,
                        };

                        // Include pvnode-specific fields if available
                        if (hasPvnodeData) {
                            if (data.watts_clearsky[time] != null && !data.siteWidePowers) {
                                entry.clearsky = data.watts_clearsky[time] / globalunit;
                            }
                            if (data.temperature?.[time] != null) {
                                entry.temp = data.temperature[time];
                            }
                            if (data.weather_code?.[time] != null) {
                                entry.weather_code = data.weather_code[time];
                            }
                            // Variability band (pvnode Plus)
                            if (data.watts_min?.[time] != null && !data.siteWidePowers) {
                                entry.y_min = data.watts_min[time] / globalunit;
                            }
                            if (data.watts_max?.[time] != null && !data.siteWidePowers) {
                                entry.y_max = data.watts_max[time] / globalunit;
                            }
                        }

                        jsonData.push(entry);

                        if (jsonDataSummary?.[timestamp] === undefined) {
                            jsonDataSummary[timestamp] = 0;
                        }

                        jsonDataSummary[timestamp] = Math.round((jsonDataSummary[timestamp] + power) * 1000) / 1000; // Limit result to 3 digits

                        // Accumulate clearsky for summary (pvnode only, summed across plants)
                        if (hasPvnodeData && data.watts_clearsky[time] != null) {
                            if (jsonDataSummaryClearsky[timestamp] === undefined) {
                                jsonDataSummaryClearsky[timestamp] = 0;
                            }
                            jsonDataSummaryClearsky[timestamp] =
                                Math.round(
                                    (jsonDataSummaryClearsky[timestamp] + data.watts_clearsky[time] / globalunit) *
                                        1000,
                                ) / 1000;
                        }

                        // Temperature and weather_code for summary (first value wins, same for all plants)
                        if (hasPvnodeData) {
                            if (data.temperature?.[time] != null && jsonDataSummaryTemp[timestamp] === undefined) {
                                jsonDataSummaryTemp[timestamp] = data.temperature[time];
                            }
                            if (
                                data.weather_code?.[time] != null &&
                                jsonDataSummaryWeatherCode[timestamp] === undefined
                            ) {
                                jsonDataSummaryWeatherCode[timestamp] = data.weather_code[time];
                            }
                            // Variability band for summary (summed across plants)
                            if (data.watts_min?.[time] != null) {
                                jsonDataSummaryMin[timestamp] =
                                    Math.round(
                                        ((jsonDataSummaryMin[timestamp] || 0) + data.watts_min[time] / globalunit) *
                                            1000,
                                    ) / 1000;
                            }
                            if (data.watts_max?.[time] != null) {
                                jsonDataSummaryMax[timestamp] =
                                    Math.round(
                                        ((jsonDataSummaryMax[timestamp] || 0) + data.watts_max[time] / globalunit) *
                                            1000,
                                    ) / 1000;
                            }
                        }
                    }

                    this.log.debug(`generated JSON data of "${plant.name}": ${JSON.stringify(jsonData)}`);
                    await this.setState(`plants.${cleanPlantId}.JSONData`, {
                        val: JSON.stringify(jsonData, null, 2),
                        ack: true,
                    });

                    // JSON Table
                    const jsonTable = [];
                    let wattindex = 0;
                    for (const time in data.watts) {
                        const power = data.watts[time] / globalunit;

                        const tableRow = {
                            Time: time,
                            Power: this.formatValue(power, this.config.watt_kw ? 0 : 3),
                        };

                        // Include pvnode-specific fields if available
                        if (hasPvnodeData) {
                            if (data.watts_clearsky[time] != null && !data.siteWidePowers) {
                                tableRow.Clearsky = this.formatValue(
                                    data.watts_clearsky[time] / globalunit,
                                    this.config.watt_kw ? 0 : 3,
                                );
                            }
                            if (data.temperature?.[time] != null) {
                                tableRow.Temperature = data.temperature[time];
                            }
                            if (data.weather_code?.[time] != null) {
                                tableRow.WeatherCode = data.weather_code[time];
                            }
                        }

                        jsonTable.push(tableRow);

                        if (index === 0) {
                            jsonTableSummary[wattindex] = { Time: time };
                            jsonTableSummary[wattindex]['Total'] = power;
                            if (hasPvnodeData) {
                                jsonTableSummary[wattindex]['TotalClearsky'] = 0;
                            }
                        } else {
                            jsonTableSummary[wattindex]['Total'] = jsonTableSummary[wattindex]['Total'] + power;
                        }

                        // Accumulate clearsky for summary table (pvnode only)
                        if (hasPvnodeData && data.watts_clearsky[time] != null) {
                            jsonTableSummary[wattindex]['TotalClearsky'] =
                                (jsonTableSummary[wattindex]['TotalClearsky'] || 0) +
                                data.watts_clearsky[time] / globalunit;
                        }

                        // Temperature and weather_code for summary table (first value wins)
                        if (hasPvnodeData) {
                            if (
                                data.temperature?.[time] != null &&
                                jsonTableSummary[wattindex]['Temperature'] === undefined
                            ) {
                                jsonTableSummary[wattindex]['Temperature'] = data.temperature[time];
                            }
                            if (
                                data.weather_code?.[time] != null &&
                                jsonTableSummary[wattindex]['WeatherCode'] === undefined
                            ) {
                                jsonTableSummary[wattindex]['WeatherCode'] = data.weather_code[time];
                            }
                        }

                        jsonTableSummary[wattindex][plant.name] = this.formatValue(power, this.config.watt_kw ? 0 : 3);
                        wattindex++;
                    }

                    this.log.debug(`generated JSON table of "${plant.name}": ${JSON.stringify(jsonTable)}`);
                    await this.setState(`plants.${cleanPlantId}.JSONTable`, {
                        val: JSON.stringify(jsonTable, null, 2),
                        ack: true,
                    });

                    // JSON Graph
                    if (this.config.chartingEnabled) {
                        const jsonGraphData = [];
                        const jsonGraphLabels = [];

                        for (const time in data.watts) {
                            const timeMoment = moment(time);

                            if (!this.config.chartingJustToday || timeMoment.date() === todaysDate) {
                                const timeInCustomFormat = timeMoment.format(this.config.chartingLabelFormat);

                                // Add label if not exists
                                if (!jsonGraphLabelSummary.includes(timeInCustomFormat)) {
                                    jsonGraphLabelSummary.push(timeInCustomFormat);
                                }

                                jsonGraphLabels.push(timeInCustomFormat);
                                jsonGraphData.push(data.watts[time] / globalunit);
                            }
                        }

                        // https://github.com/Scrounger/ioBroker.vis-materialdesign/blob/master/README.md
                        const jsonGraph = {
                            // graph
                            data: jsonGraphData,
                            type: 'bar',
                            legendText: plant.name,
                            displayOrder: index + 1,
                            color: plantArray[index].graphcolor,
                            tooltip_AppendText: this.config.watt_kw ? 'W' : 'kW',
                            //datalabel_append: this.config.watt_kw ? 'W' : 'kW',
                            datalabel_show: true,
                            datalabel_rotation: this.config.chartingRoation,
                            datalabel_color: plantArray[index].labelcolor,
                            datalabel_fontSize: this.config.chartingLabelSize,

                            // graph bar chart spfeicifc
                            barIsStacked: true,
                            barStackId: 1,

                            // graph y-Axis
                            yAxis_id: 0,
                            yAxis_position: 'left',
                            yAxis_show: true,
                            yAxis_appendix: this.config.watt_kw ? 'W' : 'kW',
                            yAxis_step: this.config.chartingAxisStepY,
                            yAxis_max: plantPowerInstalled / globalunit,
                            yAxis_maximumDigits: this.config.watt_kw ? 0 : 3,
                        };

                        jsonGraphSummary.push({
                            ...jsonGraph,
                            yAxis_max: totalPowerInstalled / globalunit,
                        });

                        this.log.debug(`generated JSON graph of "${plant.name}": ${JSON.stringify(jsonGraph)}`);
                        await this.setState(`plants.${cleanPlantId}.JSONGraph`, {
                            val: JSON.stringify({ graphs: [jsonGraph], axisLabels: jsonGraphLabels }, null, 2),
                            ack: true,
                        });
                    } else {
                        await this.setState(`plants.${cleanPlantId}.JSONGraph`, {
                            val: JSON.stringify({}),
                            ack: true,
                            q: 0x02,
                            c: 'Charting is disabled',
                        });
                    }

                    await this.setState(`plants.${cleanPlantId}.lastUpdated`, { val: moment().valueOf(), ack: true });

                    this.log.debug(`finished plant update: "${plant.name}"`);
                } catch (err) {
                    this.log.debug(`unable to update "${plant.name}": ${err}`);
                }
            }
        });

        this.log.debug('finished plants update');

        if (this.config.everyhourEnabled) {
            await this.saveEveryHourSummary(TYPE_ENERGY, 'summary.energy.hoursToday', todaysDate);
            await this.saveEveryHourSummary(TYPE_ENERGY, 'summary.energy.hoursTomorrow', tomorrowDate);

            await this.saveEveryHourSummary(TYPE_POWER, 'summary.power.hoursToday', todaysDate);
            await this.saveEveryHourSummary(TYPE_POWER, 'summary.power.hoursTomorrow', tomorrowDate);

            for (const { channel, dayOfMonth } of additionalHourDays) {
                await this.saveEveryHourSummary(TYPE_ENERGY, `summary.energy.${channel}`, dayOfMonth);
                await this.saveEveryHourSummary(TYPE_POWER, `summary.power.${channel}`, dayOfMonth);
            }

            this.log.debug(`global time: ${JSON.stringify(this.globalEveryHour)}`);
        }

        await this.setStateChangedAsync('summary.energy.now', { val: Number(totalEnergyNow / globalunit), ack: true });
        await this.setStateChangedAsync('summary.energy.nowUntilEndOfDay', {
            val: Number(totalEnergyNowUntilEndOfDay / globalunit),
            ack: true,
        });
        await this.setStateChangedAsync('summary.energy.today', {
            val: Number(totalEnergyToday / globalunit),
            ack: true,
        });
        await this.setStateChangedAsync('summary.energy.tomorrow', {
            val: Number(totalEnergyTomorrow / globalunit),
            ack: true,
        });
        for (const offset of additionalDayOffsets) {
            await this.setStateChangedAsync(`summary.energy.day${offset}`, {
                val: Number(totalEnergyDays[offset] / globalunit),
                ack: true,
            });
        }
        await this.setStateChangedAsync('summary.power.now', { val: Number(totalPowerNow / globalunit), ack: true });
        await this.setStateChangedAsync('summary.power.installed', {
            val: Number(totalPowerInstalled / globalunit),
            ack: true,
        });

        // add summary to InfluxDB
        await asyncForEach(Object.keys(jsonDataSummary), async time => {
            await this.addToInfluxDB(`summary.power`, Number(time), jsonDataSummary[time]);
        });

        // JSON Data
        const hasPvnodeSummary = this.config.service === 'pvnode' && Object.keys(jsonDataSummaryClearsky).length > 0;
        const jsonDataSummaryFormat = Object.keys(jsonDataSummary).map(time => {
            const entry = {
                t: Number(time),
                y: jsonDataSummary[time],
            };
            if (hasPvnodeSummary) {
                if (jsonDataSummaryClearsky[time] != null) {
                    entry.clearsky = jsonDataSummaryClearsky[time];
                }
                if (jsonDataSummaryTemp[time] != null) {
                    entry.temp = jsonDataSummaryTemp[time];
                }
                if (jsonDataSummaryWeatherCode[time] != null) {
                    entry.weather_code = jsonDataSummaryWeatherCode[time];
                }
                if (jsonDataSummaryMin[time] != null) {
                    entry.y_min = jsonDataSummaryMin[time];
                }
                if (jsonDataSummaryMax[time] != null) {
                    entry.y_max = jsonDataSummaryMax[time];
                }
            }
            return entry;
        });
        await this.setState('summary.JSONData', { val: JSON.stringify(jsonDataSummaryFormat, null, 2), ack: true });

        // JSON Table
        const jsonTableSummaryFormat = jsonTableSummary.map(row => {
            row['Total'] = this.formatValue(row['Total'], this.config.watt_kw ? 0 : 3);
            if (hasPvnodeSummary && row['TotalClearsky'] != null) {
                row['TotalClearsky'] = this.formatValue(row['TotalClearsky'], this.config.watt_kw ? 0 : 3);
            }
            return row;
        });
        await this.setState('summary.JSONTable', { val: JSON.stringify(jsonTableSummaryFormat, null, 2), ack: true });

        // JSON Graph
        if (this.config.chartingEnabled) {
            if (!this.config.chartingSummary) {
                await this.setState('summary.JSONGraph', {
                    val: JSON.stringify({ graphs: jsonGraphSummary, axisLabels: jsonGraphLabelSummary }, null, 2),
                    ack: true,
                });
            } else {
                const jsonGraphSummaryTotal = {
                    // graph
                    data: Object.keys(jsonDataSummary)
                        .filter(time => !this.config.chartingJustToday || moment(Number(time)).date() === todaysDate)
                        .map(time => jsonDataSummary[time]),
                    type: 'bar',
                    legendText: 'Total', // TODO: Configurable ?
                    displayOrder: 1,
                    color: this.config.chartingSummaryGraphcolor,
                    tooltip_AppendText: this.config.watt_kw ? 'W' : 'kW',
                    //datalabel_append: this.config.watt_kw ? 'W' : 'kW',
                    datalabel_show: true,
                    datalabel_rotation: this.config.chartingRoation,
                    datalabel_color: this.config.chartingSummaryLabelcolor,
                    datalabel_fontSize: this.config.chartingLabelSize,

                    // graph y-Axis
                    yAxis_id: 0,
                    yAxis_position: 'left',
                    yAxis_show: true,
                    yAxis_appendix: this.config.watt_kw ? 'W' : 'kW',
                    yAxis_step: this.config.chartingAxisStepY,
                    yAxis_max: totalPowerInstalled / globalunit,
                    yAxis_maximumDigits: this.config.watt_kw ? 0 : 3,
                };

                await this.setState('summary.JSONGraph', {
                    val: JSON.stringify(
                        { graphs: [jsonGraphSummaryTotal], axisLabels: jsonGraphLabelSummary },
                        null,
                        2,
                    ),
                    ack: true,
                });
            }
        } else {
            await this.setState('summary.JSONGraph', {
                val: JSON.stringify({}),
                ack: true,
                q: 0x02,
                c: 'Charting is disabled',
            });
        }

        await this.setState('summary.lastUpdated', { val: moment().valueOf(), ack: true });

        await this.updateActualWeatherData();
    }

    async updateActualWeatherData() {
        if (this.hasApiKey && this.config.weatherEnabled) {
            try {
                const serviceDataState = await this.getStateAsync('weather.service.data');
                if (serviceDataState && serviceDataState.val) {
                    const data = JSON.parse(serviceDataState.val);

                    if (data?.result) {
                        const weatherNow = data.result
                            .filter(weather => moment(weather.datetime).valueOf() < moment().valueOf())
                            .pop();

                        if (weatherNow) {
                            this.log.debug(
                                `[updateActualWeatherData] filling states with weather info from: ${JSON.stringify(weatherNow)}`,
                            );

                            await this.setStateChangedAsync('weather.sky', { val: Number(weatherNow.sky), ack: true });
                            await this.setStateChangedAsync('weather.datetime', {
                                val: moment(weatherNow.datetime).valueOf(),
                                ack: true,
                            });
                            await this.setStateChangedAsync('weather.temperature', {
                                val: Number(weatherNow.temperature),
                                ack: true,
                            });
                            await this.setStateChangedAsync('weather.condition', {
                                val: weatherNow.condition,
                                ack: true,
                            });
                            await this.setStateChangedAsync('weather.icon', { val: weatherNow.icon, ack: true });
                            await this.setStateChangedAsync('weather.wind_speed', {
                                val: Number(weatherNow.wind_speed),
                                ack: true,
                            });
                            await this.setStateChangedAsync('weather.wind_degrees', {
                                val: Number(weatherNow.wind_degrees),
                                ack: true,
                            });
                            await this.setStateChangedAsync('weather.wind_direction', {
                                val: weatherNow.wind_direction,
                                ack: true,
                            });
                        }
                    }
                }
            } catch (err) {
                this.log.error(`[updateActualWeatherData] failed to update weather data: ${err}`);
            }
        }
    }

    async updateServiceWeatherData() {
        try {
            if (this.hasApiKey && this.config.weatherEnabled) {
                if (this.config.service === 'forecastsolar') {
                    // https://api.forecast.solar/:key/weather/:lat/:lon (Professional account only)
                    const url = `https://api.forecast.solar/${this.config.apiKey}/weather/${this.pvLatitude}/${this.pvLongitude}`;
                    this.logSensitive(`[updateServiceWeatherData] url (professional account only): ${url}`);

                    try {
                        const serviceResponse = await axios.get(url);

                        this.log.debug(
                            `[updateServiceWeatherData] received data: ${JSON.stringify(serviceResponse.data)}`,
                        );

                        if (serviceResponse) {
                            await this.setState('weather.service.data', {
                                val: JSON.stringify(serviceResponse.data.result),
                                ack: true,
                            });
                            await this.setState(`weather.service.lastUpdated`, { val: moment().valueOf(), ack: true });
                        }
                    } catch (error) {
                        if (error === 'Error: Request failed with status code 429') {
                            this.log.error('too many data requests');
                        } else if (error === 'Error: Request failed with status code 400') {
                            this.log.error(
                                'entry out of range (check the notes in settings) => check azimuth, tilt, longitude,latitude',
                            );
                        } else {
                            this.log.error(`Axios Error ${error}`);
                        }
                    }
                } else {
                    this.log.warn(`[updateServiceWeatherData] weather data is just available for "forecastsolar"`);
                }
            }
        } catch (err) {
            this.log.error(`[updateServiceWeatherData] error: ${err}`);
        }
    }

    async updateServiceData() {
        if (this.config.service === 'pvnode') {
            await this.updatePvnodeServiceData();
            return;
        }

        const plantArray = this.getPlantConfigData();

        await asyncForEach(plantArray, async plant => {
            const cleanPlantId = this.cleanNamespace(plant.name);

            let url = '';
            let requestHeader = {};

            if (this.config.service === 'forecastsolar') {
                if (this.hasApiKey) {
                    // https://api.forecast.solar/:apikey/estimate/:lat/:lon/:dec/:az/:kwp
                    url = `https://api.forecast.solar/${this.config.apiKey}/estimate/${this.pvLatitude}/${this.pvLongitude}/${plant.tilt}/${plant.azimuth}/${plant.peakpower}?damping_morning=${plant.dampm ?? '0'}&damping_evening=${plant.dampe ?? '0'}&time=utc`;
                } else {
                    // https://api.forecast.solar/estimate/:lat/:lon/:dec/:az/:kwp
                    url = `https://api.forecast.solar/estimate/${this.pvLatitude}/${this.pvLongitude}/${plant.tilt}/${plant.azimuth}/${plant.peakpower}?damping_morning=${plant.dampm ?? '0'}&damping_evening=${plant.dampe ?? '0'}&time=utc`;
                }
            } else if (this.config.service === 'solcast') {
                // url = `https://api.solcast.com.au/data/forecast/rooftop_pv_power?format=json&hours=48&loss_factor=1&latitude=${this.pvLatitude}&longitude=${this.pvLongitude}&tilt=${plant.tilt}&azimuth=${this.convertAzimuth(plant.azimuth)}&capacity=${plant.peakpower}&period=PT30M&output_parameters=pv_power_rooftop&api_key=${this.config.apiKey}`;
                url = `https://api.solcast.com.au/rooftop_sites/${plant.resourceId}/forecasts?format=json&api_key=${this.config.apiKey}`;

                requestHeader = {
                    headers: {
                        'User-Agent':
                            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
                    },
                };
            } else if (this.config.service === 'spa') {
                url = `https://solarenergyprediction.p.rapidapi.com/v2.0/solar/prediction?decoration=forecast.solar&lat=${this.pvLatitude}&lon=${this.pvLongitude}&deg=${plant.tilt}&az=${plant.azimuth}&wp=${plant.peakpower * 1000}`;
                if (this.hasApiKey) {
                    requestHeader = {
                        headers: {
                            'X-RapidAPI-Key': this.config.apiKey,
                            'X-RapidAPI-Host': 'solarenergyprediction.p.rapidapi.com',
                        },
                    };
                }
            }

            if (url) {
                // Force update when url changed
                const serviceDataUrlState = await this.getStateAsync(`plants.${cleanPlantId}.service.url`);
                const lastUrl = serviceDataUrlState && serviceDataUrlState.val ? serviceDataUrlState.val : '';

                const serviceDataLastUpdatedState = await this.getStateAsync(
                    `plants.${cleanPlantId}.service.lastUpdated`,
                );
                const lastUpdate =
                    serviceDataLastUpdatedState && serviceDataLastUpdatedState.val
                        ? Number(serviceDataLastUpdatedState.val)
                        : 0;

                this.logSensitive(`plant "${plant.name}" - last update: ${lastUpdate}, service url: ${url}`);

                if (lastUrl !== url || !lastUpdate || moment().valueOf() - lastUpdate > 60 * 60 * 1000) {
                    try {
                        this.log.debug(`Starting update of ${plant.name}`);

                        const serviceResponse = await axios.get(url, requestHeader);

                        this.log.debug(
                            `received "${this.config.service}" data for plant "${plant.name}": ${JSON.stringify(serviceResponse.data)}`,
                        );

                        let data;
                        let message;

                        if (this.config.service === 'forecastsolar') {
                            data = serviceResponse.data.result;
                            message = serviceResponse.data.message;

                            this.log.debug(
                                `rate limit for forecastsolar API: ${message.ratelimit.limit} (${message.ratelimit.remaining} left in period)`,
                            );
                        } else if (this.config.service === 'solcast') {
                            data = solcast.convertToForecast(serviceResponse.data);
                            this.log.debug(`[parseSolcastToForecast] converted JSON: ${JSON.stringify(data)}`);

                            message = { info: { place: '-' }, type: 'Solcast' };
                        } else if (this.config.service === 'spa') {
                            data = serviceResponse.data.result;
                            message = serviceResponse.data.message;
                        }

                        await this.setState(`plants.${cleanPlantId}.service.url`, { val: url, ack: true });
                        await this.setState(`plants.${cleanPlantId}.service.data`, {
                            val: JSON.stringify(data, null, 2),
                            ack: true,
                        });
                        await this.setState(`plants.${cleanPlantId}.service.lastUpdated`, {
                            val: moment().valueOf(),
                            ack: true,
                        });
                        await this.setState(`plants.${cleanPlantId}.service.message`, { val: message.type, ack: true });
                        await this.setState(`plants.${cleanPlantId}.place`, { val: message.info.place, ack: true });
                    } catch (error) {
                        this.handleServiceError(error);
                    }
                } else {
                    this.log.debug(`Last update of "${plant.name}" is within refresh interval - skipping`);
                }

                this.log.debug('received all data');
            }
        });
    }

    /**
     * Read the stored service url and the timestamp of the last successful request of a plant.
     *
     * @param {string} cleanPlantId - Cleaned plant id
     * @returns {Promise<{lastUrl: string, lastUpdate: number}>} Stored url and last update (0 if unknown)
     */
    async getPvnodeServiceState(cleanPlantId) {
        const urlState = await this.getStateAsync(`plants.${cleanPlantId}.service.url`);
        const lastUpdatedState = await this.getStateAsync(`plants.${cleanPlantId}.service.lastUpdated`);

        return {
            lastUrl: urlState && urlState.val ? String(urlState.val) : '',
            lastUpdate: lastUpdatedState && lastUpdatedState.val ? Number(lastUpdatedState.val) : 0,
        };
    }

    /**
     * Fetch pvnode service data (v1 or v2 depending on config).
     */
    async updatePvnodeServiceData() {
        if (this.config.pvnodeV2) {
            await this.updatePvnodeV2ServiceData();
            return;
        }

        // pvnode API v1 was shut down on 2027-01-01
        if (moment().isSameOrAfter(moment('2027-01-01', 'YYYY-MM-DD'))) {
            this.log.error(
                '[pvnode v1] pvnode API v1 was shut down on 2027-01-01. Please migrate to API v2 in the adapter configuration.',
            );
            return;
        }

        const plantArray = this.getPlantConfigData();
        const forecastDays = this.getPvnodeForecastDays();
        const requestHeader = {
            headers: {
                Authorization: `Bearer ${this.config.apiKey}`,
            },
        };

        // On first run after startup fetch all plants; afterwards rotate one per poll cycle.
        const plantsToFetch = !this.pvnodeServiceDataFetched
            ? plantArray
            : [plantArray[this.pvnodePlantFetchIndex % plantArray.length]];

        if (!this.pvnodeServiceDataFetched) {
            this.log.info(`[pvnode v1] Startup: fetching all ${plantArray.length} plant(s)`);
        } else {
            const idx = this.pvnodePlantFetchIndex % plantArray.length;
            this.log.info(
                `[pvnode v1] Rotating fetch ${idx + 1}/${plantArray.length}: plant "${plantsToFetch[0].name}"`,
            );
        }

        for (const plant of plantsToFetch) {
            const cleanPlantId = this.cleanNamespace(plant.name);
            const orientation = pvnode.convertAzimuthToOrientation(plant.azimuth);
            let url = `https://api.pvnode.com/v1/forecast/?latitude=${this.pvLatitude}&longitude=${this.pvLongitude}&slope=${plant.tilt}&orientation=${orientation}&pv_power_kw=${plant.peakpower}&required_data=pv_watts,temp,weather_code&clearsky_data=true&past_days=0&forecast_days=${forecastDays}`;

            if (this.config.pvnodeExtraParams) {
                url += `&${this.config.pvnodeExtraParams}`;
            }

            this.logSensitive(`[pvnode v1] plant "${plant.name}" - service url: ${url}`);

            // In rotation: always fetch. On startup: only fetch if the URL changed (config update)
            // or the stored data is older than one full rotation (poll interval * number of plants).
            let fetchPlant = this.pvnodeServiceDataFetched;
            if (!fetchPlant) {
                const { lastUrl, lastUpdate } = await this.getPvnodeServiceState(cleanPlantId);
                const maxAge = Math.max(this.reqInterval * plantArray.length - 60 * 1000, 0);
                const age = moment().valueOf() - lastUpdate;

                fetchPlant = lastUrl !== url || !lastUpdate || age >= maxAge;
                if (!fetchPlant) {
                    this.log.info(
                        `[pvnode v1] Startup: data of plant "${plant.name}" is still current (${Math.round(age / 60000)} min old) - skipping request`,
                    );
                }
            }

            if (fetchPlant) {
                try {
                    const serviceResponse = await axios.get(url, requestHeader);

                    this.log.debug(`[pvnode v1] received raw data: ${JSON.stringify(serviceResponse.data)}`);
                    this.log.info(
                        `[pvnode v1] response (${plant.name}): HTTP ${serviceResponse.status}, ${serviceResponse.data?.values?.length ?? 0} value(s)`,
                    );

                    const data = pvnode.convertToForecast(serviceResponse.data);
                    this.log.debug(`[pvnode v1] converted JSON: ${JSON.stringify(data)}`);
                    this.log.info(
                        `[pvnode v1] converted (${plant.name}): ${Object.keys(data.watts).length} power slots, ` +
                            `${Object.keys(data.watts_clearsky).length} clearsky slots, ` +
                            `${Object.keys(data.temperature).length} temp slots, ` +
                            `today=${data.watt_hours_day[moment().format('YYYY-MM-DD')] ?? 0} Wh, ` +
                            `tomorrow=${data.watt_hours_day[moment().add(1, 'days').format('YYYY-MM-DD')] ?? 0} Wh`,
                    );

                    await this.setState(`plants.${cleanPlantId}.service.url`, { val: url, ack: true });
                    await this.setState(`plants.${cleanPlantId}.service.data`, {
                        val: JSON.stringify(data, null, 2),
                        ack: true,
                    });
                    await this.setState(`plants.${cleanPlantId}.service.lastUpdated`, {
                        val: moment().valueOf(),
                        ack: true,
                    });
                    await this.setState(`plants.${cleanPlantId}.service.message`, { val: 'pvnode', ack: true });
                    await this.setState(`plants.${cleanPlantId}.place`, { val: '-', ack: true });
                } catch (error) {
                    this.handleServiceError(error);
                }
            }
        }

        if (!this.pvnodeServiceDataFetched) {
            this.pvnodeServiceDataFetched = true;
            this.pvnodePlantFetchIndex = 0;
        } else {
            this.pvnodePlantFetchIndex = (this.pvnodePlantFetchIndex + 1) % plantArray.length;
        }
    }

    /**
     * Fetch pvnode service data using API v2 (site_id-based).
     *
     * A single request fetches site-wide values and per-string data. When the
     * response contains a `strings` array and multiple plants are configured,
     * each plant receives its own string forecast matched by index. Otherwise
     * the site total is stored in plant[0] and additional plants get empty data.
     */
    async updatePvnodeV2ServiceData() {
        const plantArray = this.getPlantConfigData();
        const forecastDays = this.getPvnodeForecastDays();
        const requestHeader = {
            headers: {
                Authorization: `Bearer ${this.config.apiKey}`,
            },
        };

        let url = `https://api.pvnode.com/v2/forecast/${this.config.pvnodeSiteId}?forecast_days=${forecastDays}&include=clearsky&include=default&include=weather&include=strings&past_days=0`;

        // Plus tier: request the variability band (lower/upper bound of the forecast)
        if ((this.config.pvnodeTier || 'free') === 'plus' && !this.pvnodeVariabilityUnavailable) {
            url += '&include=variability';
        }

        if (this.config.pvnodeExtraParams) {
            url += `&${this.config.pvnodeExtraParams}`;
        }

        const firstPlant = plantArray[0];
        if (!firstPlant) {
            this.log.error('[pvnode v2] No plant configured. Please add at least one plant entry with a name.');
            return;
        }

        // All plants are filled by the same request - a request is required if any plant
        // has a different URL (config update) or no data yet (e.g. newly added plant)
        let urlChanged = false;
        let lastUpdate = Infinity;
        for (const plant of plantArray) {
            const serviceState = await this.getPvnodeServiceState(this.cleanNamespace(plant.name));
            if (serviceState.lastUrl !== url) {
                urlChanged = true;
            }
            lastUpdate = Math.min(lastUpdate, serviceState.lastUpdate);
        }
        const age = moment().valueOf() - lastUpdate;

        this.logSensitive(`[pvnode v2] site "${this.config.pvnodeSiteId}" - last update: ${lastUpdate}, url: ${url}`);

        // Respect the tier-based poll interval (Free: 24 h, Light: 60 min, Plus: 10 min) - also on startup,
        // to avoid wasting requests of the monthly quota on adapter restarts.
        // A small tolerance prevents skipping a cycle when the timer fires slightly early.
        const minRefreshInterval = Math.max(this.reqInterval - 60 * 1000, 0);

        if (urlChanged || !lastUpdate || age < 0 || age >= minRefreshInterval) {
            try {
                this.log.debug(`[pvnode v2] Starting update for site: ${this.config.pvnodeSiteId}`);

                let serviceResponse;
                try {
                    serviceResponse = await axios.get(url, requestHeader);
                } catch (error) {
                    // A plan without the variability band answers with 403 - retry without it
                    if (
                        axios.isAxiosError(error) &&
                        error.response?.status === 403 &&
                        url.includes('&include=variability')
                    ) {
                        this.log.warn(
                            '[pvnode v2] variability band is not available for this pvnode plan - requesting forecast without it',
                        );
                        this.pvnodeVariabilityUnavailable = true;
                        url = url.replace('&include=variability', '');
                        serviceResponse = await axios.get(url, requestHeader);
                    } else {
                        throw error;
                    }
                }

                this.log.debug(`[pvnode v2] received raw data: ${JSON.stringify(serviceResponse.data)}`);
                this.log.info(
                    `[pvnode v2] response: HTTP ${serviceResponse.status}, ${serviceResponse.data?.values?.length ?? 0} value(s)`,
                );

                const responseData = serviceResponse.data;
                const hasStrings =
                    responseData.strings &&
                    Array.isArray(responseData.strings) &&
                    responseData.strings.length > 0 &&
                    plantArray.length > 1;

                if (hasStrings) {
                    this.log.info(
                        `[pvnode v2] strings data available — distributing ${responseData.strings.length} string entries across ${plantArray.length} plants`,
                    );
                }

                // Site-wide values (weather, clearsky, totals)
                const siteData = pvnode.convertV2ToForecast(responseData);
                this.log.info(
                    `[pvnode v2] site total: ${Object.keys(siteData.watts).length} power slots, ` +
                        `today=${siteData.watt_hours_day[moment().format('YYYY-MM-DD')] ?? 0} Wh`,
                );

                for (let i = 0; i < plantArray.length; i++) {
                    const cleanId = this.cleanNamespace(plantArray[i].name);
                    let data;

                    if (hasStrings) {
                        // Per-string data matched by index
                        data = pvnode.convertV2StringToForecast(responseData, i);
                        // Temperature and weather_code are the same for every plant of the site
                        data.temperature = siteData.temperature;
                        data.weather_code = siteData.weather_code;
                        // Clearsky and the variability band are site-wide powers: plant[0] carries them only
                        // for the summary (not multiplied by the number of plants), not in its own JSON data
                        if (i === 0) {
                            data.watts_clearsky = siteData.watts_clearsky;
                            data.watts_min = siteData.watts_min;
                            data.watts_max = siteData.watts_max;
                            data.siteWidePowers = true;
                        }
                        this.log.info(
                            `[pvnode v2] plant[${i}] "${plantArray[i].name}": ${Object.keys(data.watts).length} power slots, ` +
                                `today=${data.watt_hours_day[moment().format('YYYY-MM-DD')] ?? 0} Wh`,
                        );
                    } else {
                        // No per-string data — only plant[0] gets site total, others empty
                        data = i === 0 ? siteData : null;
                    }

                    await this.setState(`plants.${cleanId}.service.url`, { val: url, ack: true });
                    await this.setState(`plants.${cleanId}.service.data`, {
                        val: data ? JSON.stringify(data, null, 2) : '',
                        ack: true,
                    });
                    await this.setState(`plants.${cleanId}.service.lastUpdated`, {
                        val: moment().valueOf(),
                        ack: true,
                    });
                    await this.setState(`plants.${cleanId}.service.message`, {
                        val:
                            i === 0 || hasStrings
                                ? 'pvnode v2'
                                : `pvnode v2 (part of site ${this.config.pvnodeSiteId})`,
                        ack: true,
                    });
                    await this.setState(`plants.${cleanId}.place`, { val: '-', ack: true });
                }

                this.pvnodeServiceDataFetched = true;
            } catch (error) {
                this.handleServiceError(error);
            }
        } else {
            if (!this.pvnodeServiceDataFetched) {
                this.log.info(
                    `[pvnode v2] Startup: stored data is still current (${Math.round(age / 60000)} min old) - skipping request`,
                );
                this.pvnodeServiceDataFetched = true;
            } else {
                this.log.debug(`[pvnode v2] Last update is within refresh interval - skipping`);
            }

            // Next request as soon as the stored data becomes outdated
            this.pvnodeNextFetchDelay = Math.max(this.reqInterval - age, 60 * 1000);
        }

        this.log.debug('[pvnode v2] received all data');
    }

    handleServiceError(error) {
        // Prefer Axios-specific handling if this is an Axios error
        if (axios.isAxiosError(error)) {
            const status = error.response && error.response.status;

            if (status === 429) {
                this.log.error('too many data requests');
            } else if (status === 400) {
                this.log.error(
                    'entry out of range (check the notes in settings) => check azimuth, tilt, longitude, latitude',
                );
            } else if (status === 401) {
                this.log.error('Unauthorized: Please check your API key');
            } else if (status === 403) {
                this.log.error('Forbidden: Access denied - check your API key and account permissions');
            } else if (status === 404) {
                this.log.error('Error: Not Found');
            } else if (status === 502) {
                this.log.error('Error: Bad Gateway');
            } else {
                const msg = error.message || String(error);
                this.log.error(`Axios Error (${status || 'no status'}): ${msg}`);
            }
        } else {
            // Fallback for non-Axios errors or unexpected error shapes
            if (error instanceof Error) {
                this.log.error(`Service Error: ${error.message}`);
            } else {
                this.log.error(`Service Error: ${String(error)}`);
            }
        }
    }

    async saveEveryHour(type, cleanPlantId, prefix, dayOfMonth, timeStr, value) {
        // timeStr example: "2022-05-23 17:30:00"
        const timeObj = moment(timeStr);
        const hourKey = timeObj.format('HH:mm:ss');

        if (this.getValidHourKeys().includes(hourKey) && dayOfMonth === moment(timeStr).date()) {
            this.log.debug(
                `[saveEveryHour] found "${type}" time ${prefix}.${hourKey} (${dayOfMonth}) - value: ${value}`,
            );

            await this.setStateChangedAsync(`${prefix}.${hourKey}`, { val: Number(value), ack: true });

            this.globalEveryHour[cleanPlantId].push({
                type: type,
                dayOfMonth: dayOfMonth,
                time: hourKey,
                value: Number(value),
            });
        } else {
            this.log.silly(
                `[saveEveryHour] no "${type}" match for plant "${cleanPlantId}" at "${timeStr}" (or ${dayOfMonth} !== ${moment(timeStr).date()})`,
            );
        }
    }

    async saveEveryHourEmptyStates(type, cleanPlantId, prefix, dayOfMonth) {
        const validHourKeys = this.getValidHourKeys();
        const filledHourKeys = this.globalEveryHour[cleanPlantId]
            .filter(e => e.dayOfMonth == dayOfMonth && e.type === type)
            .map(e => e.time);
        const unfilledHourKeys = validHourKeys.filter(hourKey => !filledHourKeys.includes(hourKey));

        if (unfilledHourKeys.length > 0) {
            this.log.debug(
                `[saveEveryHourEmptyStates] ${unfilledHourKeys.length} items missing: "${unfilledHourKeys.join(', ')}"`,
            );

            // Fill all hours with 0 (which were not included in the service data)
            await asyncForEach(unfilledHourKeys, async hourKey => {
                await this.setStateChangedAsync(`${prefix}.${hourKey}`, { val: 0, ack: true, q: 0x02 });
            });
        }
    }

    async saveEveryHourSummary(type, prefix, dayOfMonth) {
        const plantArray = this.getPlantConfigData();

        const validHourKeys = this.getValidHourKeys();

        await asyncForEach(validHourKeys, async hourKey => {
            let totalPower = 0;

            await asyncForEach(plantArray, async plant => {
                const cleanPlantId = this.cleanNamespace(plant.name);

                if (this.globalEveryHour[cleanPlantId]) {
                    totalPower += this.globalEveryHour[cleanPlantId]
                        .filter(e => e.dayOfMonth == dayOfMonth && e.time === hourKey && e.type == type)
                        .reduce((pv, cv) => pv + cv.value, 0);
                } else {
                    this.log.warn(
                        `[saveEveryHourSummary] plant "${plant.name}" (${cleanPlantId}) is missing in global hours`,
                    );
                }
            });

            this.log.debug(
                `[saveEveryHourSummary] calculated total power for "${type}" time ${prefix}.${hourKey} (${dayOfMonth}) - value: ${totalPower}`,
            );

            await this.setStateChangedAsync(`${prefix}.${hourKey}`, { val: totalPower, ack: true });
        });
    }

    async addToInfluxDB(datapoint, timestamp, value) {
        try {
            let influxInstance = this.config.influxinstace;

            if (!influxInstance) {
                return;
            }

            // Fallback for older instance configs
            if (!influxInstance.startsWith('influxdb.')) {
                influxInstance = `influxdb.${influxInstance}`;
            }

            this.log.silly(
                `[addToInfluxDB] storeState into "${influxInstance}": value "${value}" (${typeof value}) of "${this.namespace}.${datapoint}" with timestamp ${timestamp}`,
            );

            const result = await this.sendToAsync(influxInstance, 'storeState', {
                id: `${this.namespace}.${datapoint}`,
                state: {
                    ts: timestamp,
                    val: value,
                    ack: true,
                    from: `system.adapter.${this.namespace}`,
                    //q: 0
                },
            });

            this.log.silly(`[addToInfluxDB] storeState result: ${JSON.stringify(result)}`);
        } catch (err) {
            this.log.error(`[addToInfluxDB] storeState error: ${err}`);
        }
    }

    async createAndDeleteStates() {
        try {
            // fix type of "summary"
            try {
                const oSummary = await this.getObjectAsync('summary');
                if (oSummary && oSummary.type !== 'device') {
                    oSummary.type = 'device';
                    await this.setObjectAsync('summary', oSummary);
                }
            } catch (err) {
                this.log.error(`[createAndDeleteStates] cannot update summary object error: ${err}`);
            }

            if (this.hasApiKey && this.config.weatherEnabled) {
                this.log.debug('creating states for weather');

                await this.setObjectNotExistsAsync('weather', {
                    type: 'channel',
                    common: {
                        name: {
                            en: 'Weather',
                            de: 'Wetter',
                            ru: 'Погода',
                            pt: 'Clima',
                            nl: 'Weer',
                            fr: 'Météo',
                            it: 'Meteo',
                            es: 'Tiempo meteorológico',
                            pl: 'Pogoda',
                            uk: 'Погода',
                            'zh-cn': '天气',
                        },
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.service', {
                    type: 'channel',
                    common: {
                        name: {
                            en: 'API',
                            de: 'API',
                            ru: 'API',
                            pt: 'API',
                            nl: 'API',
                            fr: 'API',
                            it: 'API',
                            es: 'API',
                            pl: 'API',
                            uk: 'API',
                            'zh-cn': 'API',
                        },
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.service.data', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Weather data from service',
                            de: 'Wetterdaten vom Dienst',
                            ru: 'Данные о погоде от сервиса',
                            pt: 'Dados meteorológicos do serviço',
                            nl: 'Weergegevens van de dienst',
                            fr: 'Données météo du service',
                            it: 'Dati meteo dal servizio',
                            es: 'Datos meteorológicos del servicio',
                            pl: 'Dane pogodowe z usługi',
                            uk: 'Дані про погоду від сервісу',
                            'zh-cn': '来自服务的天气数据',
                        },
                        type: 'string',
                        role: 'weather.json',
                        read: true,
                        write: false,
                        def: '{}',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`weather.service.lastUpdated`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Last update (service)',
                            de: 'Letzte Aktualisierung (Dienst)',
                            ru: 'Последнее обновление (сервис)',
                            pt: 'Última atualização (serviço)',
                            nl: 'Laatste update (dienst)',
                            fr: 'Dernière mise à jour (service)',
                            it: 'Ultimo aggiornamento (servizio)',
                            es: 'Última actualización (servicio)',
                            pl: 'Ostatnia aktualizacja (usługa)',
                            uk: 'Останнє оновлення (сервіс)',
                            'zh-cn': '最后更新（服务）',
                        },
                        type: 'number',
                        role: 'value.time',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.datetime', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Timestamp',
                            de: 'Zeitstempel',
                            ru: 'Метка времени',
                            pt: 'Carimbo de data/hora',
                            nl: 'Tijdstempel',
                            fr: 'Horodatage',
                            it: 'Timestamp',
                            es: 'Marca de tiempo',
                            pl: 'Znacznik czasu',
                            uk: 'Мітка часу',
                            'zh-cn': '时间戳',
                        },
                        type: 'number',
                        role: 'value.time',
                        read: true,
                        write: false,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.sky', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Sky',
                            de: 'Himmel',
                            ru: 'Небо',
                            pt: 'Céu',
                            nl: 'Lucht',
                            fr: 'Ciel',
                            it: 'Cielo',
                            es: 'Cielo',
                            pl: 'Niebo',
                            uk: 'Небо',
                            'zh-cn': '天空',
                        },
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.temperature', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Temperature',
                            de: 'Temperatur',
                            ru: 'Температура',
                            pt: 'Temperatura',
                            nl: 'Temperatuur',
                            fr: 'Température',
                            it: 'Temperatura',
                            es: 'Temperatura',
                            pl: 'Temperatura',
                            uk: 'Температура',
                            'zh-cn': '温度',
                        },
                        type: 'number',
                        role: 'value.temperature',
                        unit: '°C',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.condition', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Weather condition',
                            de: 'Wetterlage',
                            ru: 'Погодные условия',
                            pt: 'Condição do tempo',
                            nl: 'Weersomstandigheden',
                            fr: 'Conditions météo',
                            it: 'Condizioni meteo',
                            es: 'Condición meteorológica',
                            pl: 'Warunki pogodowe',
                            uk: 'Погодні умови',
                            'zh-cn': '天气状况',
                        },
                        type: 'string',
                        role: 'value.condition',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.icon', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Icon',
                            de: 'Icon',
                            ru: 'Иконка',
                            pt: 'Ícone',
                            nl: 'Pictogram',
                            fr: 'Icône',
                            it: 'Icona',
                            es: 'Icono',
                            pl: 'Ikona',
                            uk: 'Іконка',
                            'zh-cn': '图标',
                        },
                        type: 'string',
                        role: 'weather.icon',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.wind_speed', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Wind speed',
                            de: 'Windgeschwindigkeit',
                            ru: 'Скорость ветра',
                            pt: 'Velocidade do vento',
                            nl: 'Windsnelheid',
                            fr: 'Vitesse du vent',
                            it: 'Velocità del vento',
                            es: 'Velocidad del viento',
                            pl: 'Prędkość wiatru',
                            uk: 'Швидкість вітру',
                            'zh-cn': '风速',
                        },
                        type: 'number',
                        role: 'value.speed.wind',
                        unit: 'km/h',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.wind_degrees', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Wind direction (degrees)',
                            de: 'Windrichtung (Grad)',
                            ru: 'Направление ветра (градусы)',
                            pt: 'Direção do vento (graus)',
                            nl: 'Windrichting (graden)',
                            fr: 'Direction du vent (degrés)',
                            it: 'Direzione del vento (gradi)',
                            es: 'Dirección del viento (grados)',
                            pl: 'Kierunek wiatru (stopnie)',
                            uk: 'Напрямок вітру (градуси)',
                            'zh-cn': '风向（度）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: '°',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync('weather.wind_direction', {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Wind direction',
                            de: 'Windrichtung',
                            ru: 'Направление ветра',
                            pt: 'Direção do vento',
                            nl: 'Windrichting',
                            fr: 'Direction du vent',
                            it: 'Direzione del vento',
                            es: 'Dirección del viento',
                            pl: 'Kierunek wiatru',
                            uk: 'Напрямок вітру',
                            'zh-cn': '风向',
                        },
                        type: 'string',
                        role: 'value.direction.wind',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });
            } else {
                await this.delObjectAsync('weather', { recursive: true });
            }

            const plantArray = this.getPlantConfigData();

            await asyncForEach(plantArray, async plant => {
                const cleanPlantId = this.cleanNamespace(plant.name);

                this.log.debug(`creating states for plant: "${plant.name}" (${cleanPlantId})`);

                await this.extendObjectAsync(`plants.${cleanPlantId}`, {
                    type: 'device',
                    common: {
                        name: plant.name,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.power`, {
                    type: 'channel',
                    common: {
                        name: {
                            en: 'Estimated power',
                            de: 'Geschätzte Leistung',
                            ru: 'Расчётная мощность',
                            pt: 'Potência estimada',
                            nl: 'Geschat vermogen',
                            fr: 'Puissance estimée',
                            it: 'Potenza stimata',
                            es: 'Potencia estimada',
                            pl: 'Szacowana moc',
                            uk: 'Розрахункова потужність',
                            'zh-cn': '预计功率',
                        },
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.power.now`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated power (now)',
                            de: 'Geschätzte Leistung (jetzt)',
                            ru: 'Расчётная мощность (сейчас)',
                            pt: 'Potência estimada (agora)',
                            nl: 'Geschat vermogen (nu)',
                            fr: 'Puissance estimée (maintenant)',
                            it: 'Potenza stimata (ora)',
                            es: 'Potencia estimada (ahora)',
                            pl: 'Szacowana moc (teraz)',
                            uk: 'Розрахункова потужність (зараз)',
                            'zh-cn': '预计功率（当前）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kW',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.power.installed`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Installed power',
                            de: 'Installierte Leistung',
                            ru: 'Установленная мощность',
                            pt: 'Potência instalada',
                            nl: 'Geïnstalleerd vermogen',
                            fr: 'Puissance installée',
                            it: 'Potenza installata',
                            es: 'Potencia instalada',
                            pl: 'Moc zainstalowana',
                            uk: 'Встановлена потужність',
                            'zh-cn': '装机功率',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWp',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.energy`, {
                    type: 'channel',
                    common: {
                        name: {
                            en: 'Estimated energy',
                            de: 'Geschätzte Energie',
                            ru: 'Расчётная энергия',
                            pt: 'Energia estimada',
                            nl: 'Geschatte energie',
                            fr: 'Énergie estimée',
                            it: 'Energia stimata',
                            es: 'Energía estimada',
                            pl: 'Szacowana energia',
                            uk: 'Розрахункова енергія',
                            'zh-cn': '预计发电量',
                        },
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.energy.now`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated energy (today until now)',
                            de: 'Geschätzte Energie (heute bis jetzt)',
                            ru: 'Расчётная энергия (сегодня до текущего момента)',
                            pt: 'Energia estimada (hoje até agora)',
                            nl: 'Geschatte energie (vandaag tot nu)',
                            fr: "Énergie estimée (aujourd'hui jusqu'à maintenant)",
                            it: 'Energia stimata (oggi fino ad ora)',
                            es: 'Energía estimada (hoy hasta ahora)',
                            pl: 'Szacowana energia (dziś do teraz)',
                            uk: 'Розрахункова енергія (сьогодні до цього моменту)',
                            'zh-cn': '预计发电量（今天截至目前）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.energy.nowUntilEndOfDay`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated energy (until end of day)',
                            de: 'Geschätzte Energie (bis Tagesende)',
                            ru: 'Расчётная энергия (до конца дня)',
                            pt: 'Energia estimada (até o fim do dia)',
                            nl: 'Geschatte energie (tot het einde van de dag)',
                            fr: "Énergie estimée (jusqu'à la fin de la journée)",
                            it: 'Energia stimata (fino a fine giornata)',
                            es: 'Energía estimada (hasta el final del día)',
                            pl: 'Szacowana energia (do końca dnia)',
                            uk: 'Розрахункова енергія (до кінця дня)',
                            'zh-cn': '预计发电量（至今天结束）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.energy.today`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated energy (today)',
                            de: 'Geschätzte Energie (heute)',
                            ru: 'Расчётная энергия (сегодня)',
                            pt: 'Energia estimada (hoje)',
                            nl: 'Geschatte energie (vandaag)',
                            fr: "Énergie estimée (aujourd'hui)",
                            it: 'Energia stimata (oggi)',
                            es: 'Energía estimada (hoy)',
                            pl: 'Szacowana energia (dziś)',
                            uk: 'Розрахункова енергія (сьогодні)',
                            'zh-cn': '预计发电量（今天）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.energy.tomorrow`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated energy (tomorrow)',
                            de: 'Geschätzte Energie (morgen)',
                            ru: 'Расчётная энергия (завтра)',
                            pt: 'Energia estimada (amanhã)',
                            nl: 'Geschatte energie (morgen)',
                            fr: 'Énergie estimée (demain)',
                            it: 'Energia stimata (domani)',
                            es: 'Energía estimada (mañana)',
                            pl: 'Szacowana energia (jutro)',
                            uk: 'Розрахункова енергія (завтра)',
                            'zh-cn': '预计发电量（明天）',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.name`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Solar plant name',
                            de: 'Name der Solaranlage',
                            ru: 'Название солнечной установки',
                            pt: 'Nome do sistema solar',
                            nl: 'Naam van de zonne-installatie',
                            fr: "Nom de l'installation solaire",
                            it: "Nome dell'impianto solare",
                            es: 'Nombre de la instalación solar',
                            pl: 'Nazwa instalacji solarnej',
                            uk: 'Назва сонячної установки',
                            'zh-cn': '太阳能电站名称',
                        },
                        type: 'string',
                        role: 'value',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service`, {
                    type: 'channel',
                    common: {
                        name: {
                            en: 'API',
                            de: 'API',
                            ru: 'API',
                            pt: 'API',
                            nl: 'API',
                            fr: 'API',
                            it: 'API',
                            es: 'API',
                            pl: 'API',
                            uk: 'API',
                            'zh-cn': 'API',
                        },
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service.url`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Service URL',
                            de: 'Dienst-URL',
                            ru: 'URL сервиса',
                            pt: 'URL do serviço',
                            nl: 'Dienst-URL',
                            fr: 'URL du service',
                            it: 'URL del servizio',
                            es: 'URL del servicio',
                            pl: 'URL usługi',
                            uk: 'URL сервісу',
                            'zh-cn': '服务 URL',
                        },
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service.data`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Forecast data from service',
                            de: 'Prognosedaten vom Dienst',
                            ru: 'Данные прогноза от сервиса',
                            pt: 'Dados de previsão do serviço',
                            nl: 'Voorspellingsgegevens van de dienst',
                            fr: 'Données de prévision du service',
                            it: 'Dati di previsione dal servizio',
                            es: 'Datos de previsión del servicio',
                            pl: 'Dane prognozy z usługi',
                            uk: 'Дані прогнозу від сервісу',
                            'zh-cn': '来自服务的预测数据',
                        },
                        type: 'string',
                        role: 'json',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service.lastUpdated`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Last update (service)',
                            de: 'Letzte Aktualisierung (Dienst)',
                            ru: 'Последнее обновление (сервис)',
                            pt: 'Última atualização (serviço)',
                            nl: 'Laatste update (dienst)',
                            fr: 'Dernière mise à jour (service)',
                            it: 'Ultimo aggiornamento (servizio)',
                            es: 'Última actualización (servicio)',
                            pl: 'Ostatnia aktualizacja (usługa)',
                            uk: 'Останнє оновлення (сервіс)',
                            'zh-cn': '最后更新（服务）',
                        },
                        type: 'number',
                        role: 'value.time',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service.message`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Service message',
                            de: 'Meldung des Dienstes',
                            ru: 'Сообщение сервиса',
                            pt: 'Mensagem do serviço',
                            nl: 'Melding van de dienst',
                            fr: 'Message du service',
                            it: 'Messaggio del servizio',
                            es: 'Mensaje del servicio',
                            pl: 'Komunikat usługi',
                            uk: 'Повідомлення сервісу',
                            'zh-cn': '服务消息',
                        },
                        type: 'string',
                        role: 'value',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.service.refresh`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Force refresh',
                            de: 'Aktualisierung erzwingen',
                            ru: 'Принудительное обновление',
                            pt: 'Forçar atualização',
                            nl: 'Vernieuwen forceren',
                            fr: "Forcer l'actualisation",
                            it: 'Forza aggiornamento',
                            es: 'Forzar actualización',
                            pl: 'Wymuś odświeżenie',
                            uk: 'Примусове оновлення',
                            'zh-cn': '强制刷新',
                        },
                        type: 'boolean',
                        role: 'button',
                        read: false,
                        write: true,
                    },
                    native: {
                        resetId: `plants.${cleanPlantId}.service.lastUpdated`,
                    },
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.place`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Location information',
                            de: 'Standortinformationen',
                            ru: 'Информация о местоположении',
                            pt: 'Informações de localização',
                            nl: 'Locatiegegevens',
                            fr: 'Informations de localisation',
                            it: 'Informazioni sulla posizione',
                            es: 'Información de ubicación',
                            pl: 'Informacje o lokalizacji',
                            uk: 'Інформація про місцезнаходження',
                            'zh-cn': '位置信息',
                        },
                        type: 'string',
                        role: 'value',
                        read: true,
                        write: false,
                        def: '',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.lastUpdated`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Last update (data)',
                            de: 'Letzte Aktualisierung (Daten)',
                            ru: 'Последнее обновление (данные)',
                            pt: 'Última atualização (dados)',
                            nl: 'Laatste update (gegevens)',
                            fr: 'Dernière mise à jour (données)',
                            it: 'Ultimo aggiornamento (dati)',
                            es: 'Última actualización (datos)',
                            pl: 'Ostatnia aktualizacja (dane)',
                            uk: 'Останнє оновлення (дані)',
                            'zh-cn': '最后更新（数据）',
                        },
                        type: 'number',
                        role: 'value.time',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.JSONData`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'JSON data',
                            de: 'JSON-Daten',
                            ru: 'Данные JSON',
                            pt: 'Dados JSON',
                            nl: 'JSON-gegevens',
                            fr: 'Données JSON',
                            it: 'Dati JSON',
                            es: 'Datos JSON',
                            pl: 'Dane JSON',
                            uk: 'Дані JSON',
                            'zh-cn': 'JSON 数据',
                        },
                        type: 'string',
                        role: 'json',
                        read: true,
                        write: false,
                        def: '{}',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.JSONGraph`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Graph data in JSON format',
                            de: 'Diagrammdaten im JSON-Format',
                            ru: 'Данные графика в формате JSON',
                            pt: 'Dados do gráfico em formato JSON',
                            nl: 'Grafiekgegevens in JSON-formaat',
                            fr: 'Données du graphique au format JSON',
                            it: 'Dati del grafico in formato JSON',
                            es: 'Datos del gráfico en formato JSON',
                            pl: 'Dane wykresu w formacie JSON',
                            uk: 'Дані графіка у форматі JSON',
                            'zh-cn': 'JSON 格式的图表数据',
                        },
                        type: 'string',
                        role: 'json',
                        read: true,
                        write: false,
                        def: '{}',
                    },
                    native: {},
                });

                await this.setObjectNotExistsAsync(`plants.${cleanPlantId}.JSONTable`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Table data in JSON format',
                            de: 'Tabellendaten im JSON-Format',
                            ru: 'Данные таблицы в формате JSON',
                            pt: 'Dados da tabela em formato JSON',
                            nl: 'Tabelgegevens in JSON-formaat',
                            fr: 'Données du tableau au format JSON',
                            it: 'Dati della tabella in formato JSON',
                            es: 'Datos de la tabla en formato JSON',
                            pl: 'Dane tabeli w formacie JSON',
                            uk: 'Дані таблиці у форматі JSON',
                            'zh-cn': 'JSON 格式的表格数据',
                        },
                        type: 'string',
                        role: 'json',
                        read: true,
                        write: false,
                        def: '{}',
                    },
                    native: {},
                });

                // update unit by config
                await this.extendObjectAsync(`plants.${cleanPlantId}.power.now`, {
                    common: {
                        unit: this.config.watt_kw ? 'W' : 'kW',
                    },
                });
                await this.extendObjectAsync(`plants.${cleanPlantId}.energy.now`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                    },
                });
                await this.extendObjectAsync(`plants.${cleanPlantId}.energy.nowUntilEndOfDay`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                    },
                });
                await this.extendObjectAsync(`plants.${cleanPlantId}.power.installed`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wp' : 'kWp',
                    },
                });
                await this.extendObjectAsync(`plants.${cleanPlantId}.energy.today`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                    },
                });
                await this.extendObjectAsync(`plants.${cleanPlantId}.energy.tomorrow`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                    },
                });

                await this.createAndDeleteForecastDayStates(`plants.${cleanPlantId}.energy`);
                await this.createAndDeleteForecastDayHoursStates(`plants.${cleanPlantId}`);

                if (this.config.everyhourEnabled) {
                    await this.createHoursStates(TYPE_ENERGY, `plants.${cleanPlantId}.energy.hoursToday`);
                    await this.createHoursStates(TYPE_ENERGY, `plants.${cleanPlantId}.energy.hoursTomorrow`);

                    await this.createHoursStates(TYPE_POWER, `plants.${cleanPlantId}.power.hoursToday`);
                    await this.createHoursStates(TYPE_POWER, `plants.${cleanPlantId}.power.hoursTomorrow`);
                } else {
                    // Delete states
                    await this.delObjectAsync(`plants.${cleanPlantId}.energy.hoursToday`, { recursive: true });
                    await this.delObjectAsync(`plants.${cleanPlantId}.energy.hoursTomorrow`, { recursive: true });

                    await this.delObjectAsync(`plants.${cleanPlantId}.power.hoursToday`, { recursive: true });
                    await this.delObjectAsync(`plants.${cleanPlantId}.power.hoursTomorrow`, { recursive: true });
                }
            });

            // update unit by config
            await this.extendObject('summary.power.now', {
                common: {
                    unit: this.config.watt_kw ? 'W' : 'kW',
                },
            });
            await this.extendObject('summary.power.installed', {
                common: {
                    unit: this.config.watt_kw ? 'Wp' : 'kWp',
                },
            });
            await this.extendObject('summary.energy.now', {
                common: {
                    unit: this.config.watt_kw ? 'Wh' : 'kWh',
                },
            });
            await this.extendObject('summary.energy.today', {
                common: {
                    unit: this.config.watt_kw ? 'Wh' : 'kWh',
                },
            });
            await this.extendObject('summary.energy.nowUntilEndOfDay', {
                common: {
                    unit: this.config.watt_kw ? 'Wh' : 'kWh',
                },
            });
            await this.extendObject('summary.energy.tomorrow', {
                common: {
                    unit: this.config.watt_kw ? 'Wh' : 'kWh',
                },
            });

            await this.createAndDeleteForecastDayStates('summary.energy');
            await this.createAndDeleteForecastDayHoursStates('summary');

            if (this.config.everyhourEnabled) {
                await this.createHoursStates(TYPE_ENERGY, 'summary.energy.hoursToday');
                await this.createHoursStates(TYPE_ENERGY, 'summary.energy.hoursTomorrow');

                await this.createHoursStates(TYPE_POWER, 'summary.power.hoursToday');
                await this.createHoursStates(TYPE_POWER, 'summary.power.hoursTomorrow');
            } else {
                await this.delObjectAsync('summary.energy.hoursToday', { recursive: true });
                await this.delObjectAsync('summary.energy.hoursTomorrow', { recursive: true });

                await this.delObjectAsync('summary.power.hoursToday', { recursive: true });
                await this.delObjectAsync('summary.power.hoursTomorrow', { recursive: true });
            }
        } catch (err) {
            this.log.error(`Error on init: ${err}`);
        }

        this.log.debug('init done');
    }

    async createHoursStates(type, prefix) {
        await this.setObjectNotExistsAsync(prefix, {
            type: 'channel',
            common: {
                name: {
                    en: 'By hour',
                    de: 'Stundenweise',
                    ru: 'По часам',
                    pt: 'Por hora',
                    nl: 'Per uur',
                    fr: 'Par heure',
                    it: 'Per ora',
                    es: 'Por hora',
                    pl: 'Według godzin',
                    uk: 'Погодинно',
                    'zh-cn': '按小时',
                },
            },
            native: {},
        });

        const validHourKeys = this.getValidHourKeys();

        // Create all states for valid hours
        await asyncForEach(validHourKeys, async hourKey => {
            if (type === TYPE_POWER) {
                await this.setObjectNotExistsAsync(`${prefix}.${hourKey}`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated power',
                            de: 'Geschätzte Leistung',
                            ru: 'Расчётная мощность',
                            pt: 'Potência estimada',
                            nl: 'Geschat vermogen',
                            fr: 'Puissance estimée',
                            it: 'Potenza stimata',
                            es: 'Potencia estimada',
                            pl: 'Szacowana moc',
                            uk: 'Розрахункова потужність',
                            'zh-cn': '预计功率',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kW',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.extendObjectAsync(`${prefix}.${hourKey}`, {
                    common: {
                        unit: this.config.watt_kw ? 'W' : 'kW',
                        desc: this.timeZone,
                    },
                    native: {
                        hourKey: hourKey,
                    },
                });
            } else if (type === TYPE_ENERGY) {
                await this.setObjectNotExistsAsync(`${prefix}.${hourKey}`, {
                    type: 'state',
                    common: {
                        name: {
                            en: 'Estimated energy',
                            de: 'Geschätzte Energie',
                            ru: 'Расчётная энергия',
                            pt: 'Energia estimada',
                            nl: 'Geschatte energie',
                            fr: 'Énergie estimée',
                            it: 'Energia stimata',
                            es: 'Energía estimada',
                            pl: 'Szacowana energia',
                            uk: 'Розрахункова енергія',
                            'zh-cn': '预计发电量',
                        },
                        type: 'number',
                        role: 'value',
                        unit: 'kWh',
                        read: true,
                        write: false,
                        def: 0,
                    },
                    native: {},
                });

                await this.extendObjectAsync(`${prefix}.${hourKey}`, {
                    common: {
                        unit: this.config.watt_kw ? 'Wh' : 'kWh',
                        desc: this.timeZone,
                    },
                    native: {
                        hourKey: hourKey,
                    },
                });
            }
        });

        // Delete invalid states for current configuration
        const allHourStates = await this.getObjectViewAsync('system', 'state', {
            startkey: `${this.namespace}.${prefix}.`,
            endkey: `${this.namespace}.${prefix}.\u9999`,
        });

        await asyncForEach(allHourStates.rows, async obj => {
            if (!validHourKeys.includes(obj.value.native.hourKey)) {
                await this.delForeignObjectAsync(obj.id);
            }
        });
    }

    getValidHourKeys() {
        const hourList = [];

        let hourInterval = 60;

        if (this.config.everyhourStepsize === STEP_HALF) {
            hourInterval = 30;
        } else if (this.config.everyhourStepsize === STEP_QUARTER) {
            hourInterval = 15;
        }

        // Solcast doesn't provide 15min forecasts
        if (this.config.service === 'solcast' && hourInterval < 30) {
            hourInterval = 30;
            this.log.info(`Hour interval is set to ${hourInterval} - smaller values not supported by Solcast`);
        }

        for (let h = 5; h < 22; h++) {
            if (this.hasApiKey) {
                for (let m = 0; m <= 45; m += hourInterval) {
                    hourList.push(`${h <= 9 ? `0${h}` : h}:${m <= 9 ? `0${m}` : m}:00`);
                }
            } else {
                hourList.push(`${h <= 9 ? `0${h}` : h}:00:00`);
            }
        }

        return hourList;
    }

    logSensitive(msg) {
        let newMsg = msg;
        for (const attr of this.ioPack.protectedNative) {
            newMsg =
                typeof msg === 'string' && this.config[attr]
                    ? msg.replace(this.config[attr], `**config.${attr}**`)
                    : msg;
        }
        this.log.debug(newMsg);
    }

    cleanNamespace(id) {
        return id
            .trim()
            .replace(/\s/g, '_') // Replace whitespaces with underscores
            .replace(/[^\p{Ll}\p{Lu}\p{Nd}]+/gu, '_') // Replace not allowed chars with underscore
            .replace(/[_]+$/g, '') // Remove underscores end
            .replace(/^[_]+/g, '') // Remove underscores beginning
            .replace(/_+/g, '_') // Replace multiple underscores with one
            .toLowerCase()
            .replace(/_([a-z])/g, (m, w) => {
                return w.toUpperCase();
            });
    }

    convertAzimuth(angle) {
        // from south to north
        let newAngle = (angle + 180) * -1;
        if (newAngle < -180) {
            newAngle = 180 + 180 + newAngle;
        }
        return newAngle;
    }

    /**
     * Messages of the web component (the plants for its settings). Messages of the device manager
     * (`dm:...`) are answered by PvforecastDeviceManagement.
     *
     * @param {ioBroker.Message} obj
     */
    onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.command || obj.command.startsWith('dm:')) {
            return;
        }
        if (obj.command === 'getPlants' && obj.callback) {
            const options = getPlantOptions(this.getPlantConfigData(), name => this.cleanNamespace(name));
            this.sendTo(obj.from, obj.command, options, obj.callback);
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback
     */
    onUnload(callback) {
        try {
            if (this.updateServiceDataTimeout) {
                this.clearTimeout(this.updateServiceDataTimeout);
            }

            if (this.updateActualDataCron) {
                this.updateActualDataCron.stop();
            }

            callback();
        } catch {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    module.exports = options => new Pvforecast(options);
} else {
    // otherwise start the instance directly
    new Pvforecast();
}
