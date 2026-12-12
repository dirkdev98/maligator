#include "readings.h"

const char *station_error(void) { return "Station reading failed"; }

int update_station(const char *id, const char *label, char *bytes, int capacity) {
	(void)id;
	(void)label;
	(void)bytes;
	(void)capacity;
	return 0;
}

void select_station(const char *id) { (void)id; }

int check_station(const char *id) { return *id != 0; }

void clear_station(unsigned int id) { (void)id; }
