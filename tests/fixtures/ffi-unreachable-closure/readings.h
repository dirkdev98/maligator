const char *station_error(void);
int update_station(const char *id, const char *label, char *bytes, int capacity);
void select_station(const char *id);
int check_station(const char *id);
void clear_station(unsigned int id);
