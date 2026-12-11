package fixtures;

final class FeatureDecisions {
  boolean enabled(OptimizelyClient client) {
    return client.isFeatureEnabled("optimizely-java-active", "fixture-user");
  }

  boolean orphaned(OptimizelyUserContext context) {
    return context.decide("optimizely-java-orphan").getEnabled();
  }
}
