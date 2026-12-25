#pragma once

#include "./defaults.h"
#include "function_object.h"
#include "temporal_object.h"
#include "value.h"

typedef struct MalVm MalVm;

/** A Temporal object as Intl.DateTimeFormat reads it. */
typedef struct MalTemporalMoment {
    MalTemporalKind kind;
    /** The exact time, or the wall-clock time of a plain object as if it were UTC. */
    f64 epoch_ms;
    /** The static calendar identifier, null for an Instant and a PlainTime. */
    const byte *calendar;
    usize calendar_length;
    /** The zone of a ZonedDateTime, otherwise empty. */
    byte zone[128];
    usize zone_length;
} MalTemporalMoment;

/** Entry points the Temporal component offers to built-ins outside Temporal. */
typedef struct MalTemporalOperations {
    /** Free an object's temporal_rs handle. */
    void (*release)(MalTemporalKind kind, void *handle);
    /** Read a Temporal.Duration's units, years through nanoseconds; false for other objects. */
    bool (*duration_units)(const MalTemporalObject *object, f64 units[10]);
    /** False for a Temporal.Duration. */
    bool (*moment)(const MalTemporalObject *object, MalTemporalMoment *moment);
    /** Date.prototype.toTemporalInstant, which Date defines when Temporal is installed. */
    MalNativeFunctionCallback date_to_temporal_instant;
} MalTemporalOperations;

/** Install the Temporal namespace. */
void mal_temporal_install(MalVm *vm);

extern const MalTemporalOperations mal_temporal_operations;
