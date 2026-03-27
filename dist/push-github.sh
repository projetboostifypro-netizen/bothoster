#!/bin/bash
# ============================================================
# BotHoster — Script de déploiement automatique vers GitHub
# Usage depuis Termux : bash push-github.sh [URL_GITHUB]
# ============================================================

GITHUB_REPO="${1:-https://github.com/projetboostifypro-netizen/bot-haven.git}"

echo ""
echo "🚀 BotHoster — Déploiement GitHub"
echo "=================================="
echo "Dépôt cible : $GITHUB_REPO"
echo ""

# Vérifier que git est installé
if ! command -v git &> /dev/null; then
  echo "⚠️  Git non trouvé. Installation..."
  pkg install git -y
fi

# Init
git init
git config user.email "projetboostifypro@gmail.com"
git config user.name "projetboostifypro-netizen"

# Ajouter tous les fichiers
git add -A
git commit -m "BotHoster — déploiement $(date '+%Y-%m-%d %H:%M')"

# Connexion GitHub
git remote remove origin 2>/dev/null || true
git remote add origin "$GITHUB_REPO"
git branch -M main

# Push (avec token si disponible)
echo ""
echo "🔐 Si demandé, entrez votre Personal Access Token GitHub comme mot de passe."
echo ""
git push -u origin main --force

echo ""
echo "✅ Site envoyé sur GitHub avec succès !"
echo ""
echo "📌 Étape suivante — Déploiement Vercel :"
echo "  1. Allez sur https://vercel.com"
echo "  2. 'Add New Project' → importez ce dépôt GitHub"
echo "  3. Framework : Other"
echo "  4. Build command : (laisser VIDE)"
echo "  5. Output directory : ."
echo "  6. Cliquez Deploy"
echo ""
